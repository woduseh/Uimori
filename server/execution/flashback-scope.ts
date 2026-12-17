import type { NarrativeReadScope } from '../../core/narrative-ledger.js';
import type { RunSnapshot } from '../../core/types.js';
import type { Store } from '../store.js';

export type ResolvedFlashbackReadScope = {
  readScope: NarrativeReadScope;
  readThroughRevision: string | null;
  history: RunSnapshot['history'];
  reanchored: boolean;
};

function readValidHistoryForChat(
  store: Store,
  chatId: string,
  revision: string
): RunSnapshot['history'] | null {
  const row = store.db
    .prepare(
      'SELECT 1 FROM sources s WHERE s.id = ? AND s.chat_id = ? AND (s.run_id IS NULL OR EXISTS (SELECT 1 FROM runs r WHERE r.id = s.run_id))'
    )
    .get(revision, chatId);
  if (!row) return null;
  try {
    return store.history(revision);
  } catch {
    return null;
  }
}

/**
 * Resolves a flashback `readScope` defensively against missing/deleted anchor scenes.
 *
 * CRITICAL SAFETY INVARIANT: NEVER falls back to `writeParentRevision` or the current chat head,
 * because those contain future scenes written after the flashback's anchor point.
 *
 * Resolution order when `readThroughRevision` is missing:
 * 1. If `capturedSources` recorded the original anchor ancestry and includes `readThroughRevision`,
 *    pick the nearest surviving predecessor strictly before it in `capturedSources`.
 * 2. Otherwise fall back strictly to explicit baseline (`readThroughRevision: null`, empty history).
 */
export function resolveFlashbackReadScope(
  store: Store,
  chatId: string,
  readScope: NarrativeReadScope,
  options: { capturedSources?: readonly string[] } = {}
): ResolvedFlashbackReadScope {
  const rawAnchor = readScope.readThroughRevision;
  if (rawAnchor === null) {
    return {
      readScope: { ...readScope, readThroughRevision: null },
      readThroughRevision: null,
      history: [],
      reanchored: false,
    };
  }
  const directHistory = readValidHistoryForChat(store, chatId, rawAnchor);
  if (directHistory !== null) {
    return {
      readScope: { ...readScope },
      readThroughRevision: rawAnchor,
      history: directHistory,
      reanchored: false,
    };
  }
  if (options.capturedSources?.length) {
    const idx = options.capturedSources.lastIndexOf(rawAnchor);
    if (idx > 0) {
      for (let i = idx - 1; i >= 0; i--) {
        const candidateId = options.capturedSources[i]!;
        const candidateHistory = readValidHistoryForChat(store, chatId, candidateId);
        if (candidateHistory !== null) {
          return {
            readScope: { ...readScope, readThroughRevision: candidateId },
            readThroughRevision: candidateId,
            history: candidateHistory,
            reanchored: true,
          };
        }
      }
    }
  }
  return {
    readScope: { ...readScope, readThroughRevision: null },
    readThroughRevision: null,
    history: [],
    reanchored: true,
  };
}
