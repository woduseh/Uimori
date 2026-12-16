import { createHash } from 'node:crypto';
import type { RunSnapshot } from '../../core/types.js';

export function contextDependencyKey(
  snapshot: RunSnapshot,
  options: { compactedCount?: number } = {}
): string {
  const compactedCount = options.compactedCount;
  const historySlice =
    compactedCount !== undefined ? snapshot.history.slice(0, compactedCount) : snapshot.history;
  const sliceIds =
    compactedCount !== undefined ? new Set(historySlice.map((entry) => entry.revision)) : null;

  // Sia #3: Compaction dependency uses scene-independent, 1-shot-independent `policyKey`
  // plus ONLY non-verbatim (omitted/restricted) scene overrides within the compacted prefix!
  // Appending new verbatim scenes or staging uncompacted 1-shot reveals NEVER invalidates past summaries,
  // while editing/restricting/omitting a compacted scene or switching POV invalidates safely.
  // Legacy chats have neither policyKey nor visibleHistory -> 100% byte-identical!
  const narrativePolicy = snapshot.narrativeReceipt?.policyKey ?? snapshot.narrative?.policyKey;
  const timeAnchor = snapshot.narrativeReceipt?.timeAnchor ?? snapshot.narrative?.timeAnchor;
  const flashbackBaseline =
    snapshot.readScope?.mode === 'flashback' && snapshot.readScope.readThroughRevision === null;
  const nonVerbatimScenes = (snapshot.narrative?.visibleHistory ?? []).flatMap((scene) => {
    if (sliceIds && !sliceIds.has(scene.sourceId)) return [];
    if (scene.kind === 'verbatim') return [];
    return [
      scene.kind === 'restricted'
        ? [scene.sourceId, 'restricted', scene.projectionHash]
        : [scene.sourceId, 'omitted', null],
    ];
  });

  return createHash('sha256')
    .update(
      JSON.stringify({
        sceneContext: historySlice.flatMap((entry) =>
          entry.sceneContext?.revision ? [[entry.revision, entry.sceneContext]] : []
        ),
        ...((snapshot.nativeRisuExecution?.inputHistoryRevision ??
        snapshot.nativeRisuHistoryRevision)
          ? {
              nativeHistory:
                snapshot.nativeRisuExecution?.inputHistoryRevision ??
                snapshot.nativeRisuHistoryRevision,
            }
          : {}),
        ...(narrativePolicy ? { narrativePolicy } : {}),
        ...(timeAnchor ? { timeAnchor } : {}),
        ...(flashbackBaseline ? { flashbackBaseline: true } : {}),
        ...(nonVerbatimScenes.length > 0 ? { narrativeSceneVisibility: nonVerbatimScenes } : {}),
      })
    )
    .digest('hex');
}

export function matchesContextDependencyKey(
  snapshot: RunSnapshot,
  dependencyKey: string,
  compactedCount: number
): boolean {
  const compactedKey =
    compactedCount > 0
      ? contextDependencyKey(snapshot, { compactedCount })
      : contextDependencyKey(snapshot);
  if (dependencyKey === compactedKey) return true;
  // Lia F1: Pre-PR5 legacy checkpoints hashed full-history sceneContext revisions.
  // Accept the legacy full-history key only when no narrative visibility policy is active,
  // preserving 0-recompaction reuse for legacy chats with toggled uncompacted scenes.
  const hasNarrativePolicy = Boolean(
    snapshot.narrativeReceipt?.policyKey ?? snapshot.narrative?.policyKey
  );
  return (
    !hasNarrativePolicy && compactedCount > 0 && dependencyKey === contextDependencyKey(snapshot)
  );
}
