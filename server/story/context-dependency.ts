import { createHash } from 'node:crypto';
import type { RunSnapshot } from '../../core/types.js';

export function contextDependencyKey(snapshot: RunSnapshot): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        sceneContext: snapshot.history.flatMap((entry) =>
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
      })
    )
    .digest('hex');
}
