import { sha256Hex } from '../../core/sha256.js';
import {
  compactionAdvanced,
  extractInheritedCompaction,
  matchesRetainedHistory,
  readLoreRetention,
} from './lore-retention-state.js';
import { countTextTokens } from '../../core/text-tokens.js';
import {
  isSemanticIrSnapshot,
  nativeWorkSelectedLoreResources,
} from '../../core/lore-selection.js';
import { compiledPackages } from '../../core/package-context.js';
import { isDeepStrictEqual } from 'node:util';
import {
  appendLoreReads,
  DEFAULT_LORE_CONTEXT,
  retainsLoreBody,
  validateLoreContextPolicy,
  type LoreContextSnapshot,
  type LoreDependency,
  type RetainedLore,
} from '../../core/lore-context.js';
import {
  buildMainInput,
  collectRoleResources,
  roleResources,
  knowledgeReadResults,
} from '../../core/writer-tools.js';
import type { Resource, Run, RunSnapshot } from '../../core/types.js';
import { resolveFlashbackReadScope } from '../execution/flashback-scope.js';
import type { Store } from '../store.js';

/**
 * Constant compat marker written to `LoreContextSnapshot.canonHash`.
 * Lore retention is decoupled from deprecated `userNotes` so editing legacy
 * notes never invalidates retained lore or Risu `.risup` prefix caches.
 */
export const DETACHED_LORE_CANON_HASH = 'v1-detached';

/**
 * Returns true when this snapshot compiles via Semantic IR (`uimori-semantic-ir-1`).
 * In Semantic IR, dynamic/selected lore lives in volatile Zone 5a (`<turn_lore>`) after
 * the cached transcript, so carrying prior JEV `selection` lore across turns adds tail
 * token bloat with zero prefix-cache benefit. By contrast, legacy Risu `.risup` presets
 * pin prior `selection` lore before their originating turn (`loreHistory`) for byte-exact
 * prefix caching and therefore continue retaining `selection` entries intact.
 */
export { isSemanticIrSnapshot };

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
      original.chatId === run.chatId && original.runId === run.id && original.hash === current.hash
    );
  } catch {
    return false;
  }
}

export function verifiedRunLoreReads(store: Store, run: Run): RetainedLore[] {
  if (!loreRunIsCurrent(store, run)) return [];
  const source = store.sourceOriginal(run.sourceRevision!),
    resources = new Map(roleResources(run.snapshot).map((r) => [r.id, r])),
    semanticIr = isSemanticIrSnapshot(run.snapshot),
    result: RetainedLore[] = [];
  if (!semanticIr) {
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
          ...(resource.nativeRisuPosition
            ? { nativeRisuPosition: resource.nativeRisuPosition }
            : {}),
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
    for (const resource of nativeWorkSelectedLoreResources(run.snapshot)) {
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
    for (const data of knowledgeReadResults(event)) {
      const resource = resources.get(data.source.id);
      if (
        !resource ||
        resource.kind !== 'lore' ||
        resource.revision !== data.source.revision ||
        sha256Hex(resource.text) !== data.source.hash ||
        !data.text ||
        !Number.isSafeInteger(data.range.start) ||
        !Number.isSafeInteger(data.range.end) ||
        data.range.start < 0 ||
        data.range.end <= data.range.start ||
        data.range.end > resource.text.length ||
        resource.text.slice(data.range.start, data.range.end) !== data.text
      )
        continue;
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
    dependencies = loreDependencies(snapshot),
    semanticIr = isSemanticIrSnapshot(snapshot);
  const canonHash = input.canonHash;
  const reasons: string[] = [];
  let previous: RetainedLore[] = [],
    reads: RetainedLore[] = [],
    droppedEntries = 0;
  if (input.parent) {
    const old = input.parent;
    if (input.parentEligible) {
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
  const packages = compiledPackages(snapshot, 'main');
  const resources = new Map(
    collectRoleResources(snapshot, packages, { narrativeAudience: 'writer' }).map((r) => [r.id, r])
  );
  const pinned = new Set((buildMainInput(snapshot).pinnedSources ?? []).map((r) => r.id));
  const selectedIds = new Set(
    packages.flatMap((pkg) => pkg.selectedLore.map((resource) => resource.id))
  );
  const permitted = (entries: RetainedLore[]) =>
    entries.filter((entry) => {
      if (semanticIr && entry.retention === 'selection') return false;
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
  let readerRetained: LoreContextSnapshot['readerRetained'];
  if (snapshot.narrative?.isNativeWork) {
    const hasDistinctReader =
      Boolean(snapshot.narrative.readerVisibleResources) &&
      snapshot.narrative.readerVisibleResources !== snapshot.narrative.visibleResources;
    const readerResources = hasDistinctReader
      ? new Map(
          collectRoleResources(snapshot, packages, { narrativeAudience: 'reader' }).map((r) => [
            r.id,
            r,
          ])
        )
      : resources;
    const readerSelected = hasDistinctReader
      ? appendLoreReads(
          previous.filter(
            (entry) =>
              !(semanticIr && entry.retention === 'selection') &&
              (!pinned.has(entry.id) ||
                selectedIds.has(entry.id) ||
                entry.retention === 'selection') &&
              allowedEntry(entry, readerResources, dependencies)
          ),
          reads.filter(
            (entry) =>
              !(semanticIr && entry.retention === 'selection') &&
              (!pinned.has(entry.id) ||
                selectedIds.has(entry.id) ||
                entry.retention === 'selection') &&
              allowedEntry(entry, readerResources, dependencies)
          ),
          policy,
          dependencies.map((d) => d.sourceRevision),
          countTextTokens
        )
      : selected;
    if (readerSelected.entries.length > 0 || selected.entries.length > 0) {
      const retainedFullIds = [...new Set(readerSelected.entries.map((entry) => entry.id))].filter(
        (id) => {
          const resource = readerResources.get(id);
          return Boolean(
            resource &&
              retainsLoreBody(readerSelected.entries, {
                id: resource.id,
                revision: resource.revision,
                hash: sha256Hex(resource.text),
                text: resource.text,
              })
          );
        }
      );
      readerRetained = {
        retainedTokens: readerSelected.retainedTokens,
        retainedEntries: readerSelected.entries.length,
        retainedFullIds,
      };
    }
  }
  return {
    ...snapshot,
    loreContext: {
      version: 1,
      policy,
      canonHash,
      dependencies,
      entries: selected.entries,
      ...(readerRetained ? { readerRetained } : {}),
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
  const advanced = compactionAdvanced(snapshot, retained);
  const { inheritedCompaction: _previousInherited, ...snapshotWithoutInherited } = snapshot;
  const inheritedCompaction = extractInheritedCompaction(snapshot, retained, parentEligible);
  return selectLoreContext(
    inheritedCompaction
      ? { ...snapshotWithoutInherited, inheritedCompaction }
      : snapshotWithoutInherited,
    {
      canonHash: DETACHED_LORE_CANON_HASH,
      parent:
        advanced && retained
          ? { canonHash: retained.context.canonHash, entries: [] }
          : retained?.context,
      parentEligible,
      parentReads: retained && parentEligible && !advanced ? retained.reads : [],
    }
  );
}
