import type { PortableNarrativeGraph } from '../../core/narrative-entities.js';
import type { ResourceKind, ResourceModel } from '../../core/resource-editing.js';
import type { Store } from '../store.js';
import { collectRemainingCheckpointDecodedModels } from '../db/resource-checkpoint-storage.js';
import { decodeUndoModel, encodeUndoModel, parseUndoModel } from '../db/undo-codec.js';
import { imageDataHashes, scheduleImageCleanup } from '../db/unused-data.js';
import { pruneThemeAssets, themeAssetHashes } from './theme-assets.js';

export const RESOURCE_UNDO_STACK_LIMIT = 25;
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
    return {
      model: record.model as ResourceModel,
      hasGraphSnapshot: true,
      narrativeGraph:
        record.narrativeGraph &&
        typeof record.narrativeGraph === 'object' &&
        !Array.isArray(record.narrativeGraph)
          ? (record.narrativeGraph as PortableNarrativeGraph)
          : null,
    };
  }
  return { model: parsed as ResourceModel, hasGraphSnapshot: false, narrativeGraph: null };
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
      'SELECT model FROM resource_undo_entries WHERE kind=? AND id=?'
    );
    for (const row of history.iterate(kind, id)) {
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
  const topExisting = store.db
    .prepare(
      'SELECT saved_revision FROM resource_undo_entries WHERE kind=? AND id=? ORDER BY seq DESC LIMIT 1'
    )
    .get(kind, id) as { saved_revision: number } | undefined;
  const staleDroppedPayloads: unknown[] = [];
  if (topExisting && Number(topExisting.saved_revision) !== savedRevision - 1) {
    const staleRows = store.db
      .prepare('SELECT model FROM resource_undo_entries WHERE kind=? AND id=?')
      .all(kind, id) as { model: string }[];
    for (const row of staleRows) {
      const parsed = parseUndoModel(row.model);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        staleDroppedPayloads.push(parsed);
      }
    }
    store.db.prepare('DELETE FROM resource_undo_entries WHERE kind=? AND id=?').run(kind, id);
  }
  const nextSeqRow = store.db
    .prepare(
      'SELECT COALESCE(MAX(seq),0)+1 AS next_seq FROM resource_undo_entries WHERE kind=? AND id=?'
    )
    .get(kind, id) as { next_seq: number };
  store.db
    .prepare(
      'INSERT INTO resource_undo_entries(kind,id,seq,saved_revision,model) VALUES(?,?,?,?,?)'
    )
    .run(
      kind,
      id,
      Number(nextSeqRow.next_seq),
      savedRevision,
      encodeUndoModel(JSON.stringify(payload))
    );
  const overflow = store.db
    .prepare(
      'SELECT seq,model FROM resource_undo_entries WHERE kind=? AND id=? ORDER BY seq DESC LIMIT -1 OFFSET ?'
    )
    .all(kind, id, RESOURCE_UNDO_STACK_LIMIT) as { seq: number; model: string }[];
  const droppedPayloads: unknown[] = [...staleDroppedPayloads];
  if (overflow.length) {
    const del = store.db.prepare(
      'DELETE FROM resource_undo_entries WHERE kind=? AND id=? AND seq=?'
    );
    for (const row of overflow) {
      const parsed = parseUndoModel(row.model);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        droppedPayloads.push(parsed);
      }
      del.run(kind, id, row.seq);
    }
  }
  if (droppedPayloads.length) {
    cleanupDroppedUndoPayloadsInTransaction(store, kind, id, droppedPayloads, activeReferences);
  }
}

export function popResourceUndoSnapshotInTransaction(
  store: Store,
  kind: ResourceKind,
  id: string,
  savedRevision: number,
  activeReferences: unknown[],
  discardedCurrentPayload?: unknown
): void {
  if (!store.db.isTransaction) throw new Error('TRANSACTION_REQUIRED');
  const topTwo = store.db
    .prepare(
      'SELECT seq,model FROM resource_undo_entries WHERE kind=? AND id=? ORDER BY seq DESC LIMIT 2'
    )
    .all(kind, id) as { seq: number; model: string }[];
  const droppedPayloads: unknown[] = [];
  if (
    discardedCurrentPayload &&
    typeof discardedCurrentPayload === 'object' &&
    !Array.isArray(discardedCurrentPayload)
  ) {
    droppedPayloads.push(discardedCurrentPayload);
  }
  if (topTwo[0]) {
    const parsed = parseUndoModel(topTwo[0].model);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      droppedPayloads.push(parsed);
    }
    store.db
      .prepare('DELETE FROM resource_undo_entries WHERE kind=? AND id=? AND seq=?')
      .run(kind, id, topTwo[0].seq);
  }
  if (topTwo[1]) {
    store.db
      .prepare('UPDATE resource_undo_entries SET saved_revision=? WHERE kind=? AND id=? AND seq=?')
      .run(savedRevision, kind, id, topTwo[1].seq);
  }
  cleanupDroppedUndoPayloadsInTransaction(store, kind, id, droppedPayloads, activeReferences);
}
