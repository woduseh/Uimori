import { isNativeWorkContent } from '../../core/content-model.js';
import type { PortableNarrativeGraph } from '../../core/narrative-entities.js';
import { normalizeLegacyWorkPolicy } from '../../core/native-work-policy-compat.js';
import type { ResourceKind, ResourceModel } from '../../core/resource-editing.js';
import type { Store } from '../store.js';
import { collectRemainingCheckpointDecodedModels } from '../db/resource-checkpoint-storage.js';
import { decodeUndoModel, parseUndoModel } from '../db/undo-codec.js';
import { appendUndo, readUndoRows, removeUndoTop, type StoredUndo } from '../db/undo-history.js';
import { imageDataHashes, scheduleImageCleanup } from '../db/unused-data.js';
import { pruneThemeAssets, themeAssetHashes } from './theme-assets.js';

export { RESOURCE_UNDO_STACK_LIMIT } from '../db/undo-history.js';
export const WORK_UNDO_VERSION = 2;

export type WorkUndoEnvelope = {
  __uimoriWorkUndo: typeof WORK_UNDO_VERSION;
  model: ResourceModel;
  narrativeGraph: PortableNarrativeGraph | null;
};

export type ExtractedUndoSnapshot = {
  model: ResourceModel;
  hasGraphSnapshot: boolean;
  narrativeGraph: PortableNarrativeGraph | null;
};

export function buildWorkUndoPayload(
  model: ResourceModel,
  narrativeGraph: PortableNarrativeGraph | undefined | null
): WorkUndoEnvelope {
  return {
    __uimoriWorkUndo: WORK_UNDO_VERSION,
    model,
    narrativeGraph: narrativeGraph ?? null,
  };
}

// Normalize only the decoded copy. Older undo frames can depend on its exact
// original bytes as a compression dictionary; checkpoints use the same envelope.
function restoredModel(model: unknown): ResourceModel {
  if (isNativeWorkContent(model)) {
    model.work = normalizeLegacyWorkPolicy(model.work) as typeof model.work;
  }
  return model as ResourceModel;
}

export function extractLatestUndoSnapshot(raw: unknown): ExtractedUndoSnapshot | null {
  const parsed = parseUndoModel(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (
    record.__uimoriWorkUndo === WORK_UNDO_VERSION &&
    record.model &&
    typeof record.model === 'object' &&
    !Array.isArray(record.model)
  ) {
    // Only explicit null means the saved graph was empty. Missing data must
    // never turn a document restore into a request to erase today's graph.
    const graph = record.narrativeGraph;
    if (graph != null && (typeof graph !== 'object' || Array.isArray(graph))) return null;
    return {
      model: restoredModel(record.model),
      hasGraphSnapshot: graph !== undefined,
      narrativeGraph: (graph ?? null) as PortableNarrativeGraph | null,
    };
  }
  return { model: restoredModel(parsed), hasGraphSnapshot: false, narrativeGraph: null };
}

export function cleanupDroppedUndoPayloadsInTransaction(
  store: Store,
  kind: ResourceKind,
  id: string | null,
  droppedPayloads: unknown[],
  activeReferences: unknown[]
): void {
  if (!droppedPayloads.length) return;
  if (kind === 'theme') {
    const prunedThemeAssets = pruneThemeAssets(
      store.db,
      droppedPayloads.flatMap((item) =>
        item && typeof item === 'object' && !Array.isArray(item)
          ? themeAssetHashes(item as ResourceModel)
          : []
      )
    );
    if (prunedThemeAssets.length) store.scheduleBlobUnlink(prunedThemeAssets);
  }
  // Most edits keep the very same images. Check the live model before decoding
  // retained snapshots, and scan each string only once regardless of image count.
  const candidates = new Set(imageDataHashes(droppedPayloads));
  if (!candidates.size) return;
  const keep = (text: string) => {
    for (const [hex] of text.matchAll(/[a-f0-9]{64,}/gu)) {
      if (hex.length === 64) candidates.delete(hex);
      else {
        // Preserve the previous substring test for adjacent hex characters.
        for (const hash of candidates) if (hex.includes(hash)) candidates.delete(hash);
      }
      if (!candidates.size) break;
    }
  };
  for (const ref of activeReferences) {
    keep(JSON.stringify(ref) ?? '');
    if (!candidates.size) return;
  }
  const exists = store.db.prepare(
    'SELECT 1 FROM image_blobs WHERE hash=? UNION SELECT 1 FROM media_blobs WHERE hash=?'
  );
  for (const hash of candidates) if (!exists.get(hash, hash)) candidates.delete(hash);
  if (!candidates.size) return;
  if (id) {
    const history = store.db.prepare(
      'SELECT seq,model FROM resource_undo_entries WHERE kind=? AND id=? ORDER BY seq DESC'
    );
    for (const row of readUndoRows(history.iterate(kind, id))) {
      keep(decodeUndoModel(row.model) ?? '');
      if (!candidates.size) return;
    }
    for (const checkpoint of collectRemainingCheckpointDecodedModels(store.db, kind, id)) {
      keep(checkpoint);
      if (!candidates.size) return;
    }
  }
  scheduleImageCleanup(store, candidates);
}

export function pushResourceUndoSnapshotInTransaction(
  store: Store,
  kind: ResourceKind,
  id: string,
  savedRevision: number,
  payload: unknown,
  activeReferences: unknown[]
): void {
  if (!store.db.isTransaction) throw new Error('TRANSACTION_REQUIRED');
  const dropped = appendUndo(store.db, kind, id, savedRevision, payload);
  cleanupDroppedUndoPayloadsInTransaction(store, kind, id, dropped, activeReferences);
}

export function popResourceUndoSnapshotInTransaction(
  store: Store,
  kind: ResourceKind,
  id: string,
  savedRevision: number,
  activeReferences: unknown[],
  discardedCurrentPayload: unknown,
  top: { row: StoredUndo; snapshot: ExtractedUndoSnapshot }
): void {
  if (!store.db.isTransaction) throw new Error('TRANSACTION_REQUIRED');
  removeUndoTop(store.db, kind, id, savedRevision, top.row);
  const { snapshot } = top;
  cleanupDroppedUndoPayloadsInTransaction(
    store,
    kind,
    id,
    [discardedCurrentPayload, snapshot.hasGraphSnapshot ? snapshot : snapshot.model],
    activeReferences
  );
}
