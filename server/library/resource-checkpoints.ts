import { randomUUID } from 'node:crypto';
import { editableResource, type ResourceKind } from '../../core/resource-editing.js';
import { AppError, assertRevision, HelperToolError } from '../app-errors.js';
import {
  collectRemainingCheckpointDecodedModels,
  loadCheckpointsForResource,
  parseStoredResourceCheckpoint,
  RESOURCE_CHECKPOINT_LABEL_MAX_CHARS,
  RESOURCE_CHECKPOINT_LIMIT,
  resourceCheckpointKey,
  type StoredResourceCheckpoint,
} from '../db/resource-checkpoint-storage.js';
import { encodeUndoModel, parseUndoModel } from '../db/undo-codec.js';
import type { Store } from '../store.js';
import {
  exportPortableNarrativeGraph,
  replaceNarrativeGraphInTransaction,
} from './narrative-graph-store.js';
import { readForEdit, saveResource } from './resource-service.js';
import {
  buildWorkUndoPayload,
  cleanupDroppedUndoPayloadsInTransaction,
  extractLatestUndoSnapshot,
} from './work-undo.js';

export {
  RESOURCE_CHECKPOINT_KEY_PREFIX,
  RESOURCE_CHECKPOINT_LIMIT,
} from '../db/resource-checkpoint-storage.js';

export type ResourceCheckpointSummary = {
  id: string;
  kind: ResourceKind;
  resourceId: string;
  label: string;
  sourceRevision: number;
  createdAt: string;
};

function normalizeResourceId(kind: ResourceKind, id: string | undefined): string {
  return kind === 'prompt-workspace' ? 'current' : (id ?? '');
}

function assertCheckpointMutable(kind: ResourceKind, resourceId: string): void {
  if (kind === 'theme' && resourceId.startsWith('builtin:')) {
    throw new HelperToolError(400, 'THEME_BUILTIN_READONLY');
  }
  if (kind === 'illustration-preset' && resourceId.startsWith('builtin:')) {
    throw new HelperToolError(400, 'ILLUSTRATION_PRESET_BUILTIN_READONLY');
  }
}

function toSummary(entry: StoredResourceCheckpoint): ResourceCheckpointSummary {
  return {
    id: entry.id,
    kind: entry.kind,
    resourceId: entry.resourceId,
    label: entry.label,
    sourceRevision: entry.sourceRevision,
    createdAt: entry.createdAt,
  };
}

export function listResourceCheckpoints(
  store: Store,
  kind: ResourceKind,
  id?: string
): { kind: ResourceKind; id: string; checkpoints: ResourceCheckpointSummary[]; limit: number } {
  const resourceId = normalizeResourceId(kind, id);
  readForEdit(store, kind, resourceId);
  const items = loadCheckpointsForResource(store.db, kind, resourceId);
  return {
    kind,
    id: resourceId,
    checkpoints: items.map(({ entry }) => toSummary(entry)),
    limit: RESOURCE_CHECKPOINT_LIMIT,
  };
}

export function createResourceCheckpoint(
  store: Store,
  kind: ResourceKind,
  id: string | undefined,
  options: { label?: string; expectedRevision?: number } = {}
): {
  checkpoint: ResourceCheckpointSummary;
  evictedIds: string[];
  total: number;
} {
  const resourceId = normalizeResourceId(kind, id);
  assertCheckpointMutable(kind, resourceId);
  return store.transaction(() => {
    const current = readForEdit(store, kind, resourceId);
    if (options.expectedRevision !== undefined) {
      assertRevision(current.revision, options.expectedRevision);
    }
    const model = editableResource(kind, current);
    const graph =
      kind === 'content' ? (exportPortableNarrativeGraph(store.db, resourceId) ?? null) : null;
    const envelope = kind === 'content' ? buildWorkUndoPayload(model, graph) : model;
    const checkpointId = `cp_${randomUUID().replace(/-/gu, '').slice(0, 12)}`;
    const now = new Date().toISOString();
    const rawLabel = (options.label ?? '').trim();
    const label = (rawLabel || `r${current.revision} 체크포인트`).slice(
      0,
      RESOURCE_CHECKPOINT_LABEL_MAX_CHARS
    );
    const stored: StoredResourceCheckpoint = {
      version: 1,
      id: checkpointId,
      kind,
      resourceId,
      label,
      sourceRevision: current.revision,
      createdAt: now,
      payload: encodeUndoModel(JSON.stringify(envelope)),
    };
    store.db
      .prepare('INSERT OR REPLACE INTO app_metadata(key, value) VALUES(?, ?)')
      .run(resourceCheckpointKey(kind, resourceId, checkpointId), JSON.stringify(stored));

    const all = loadCheckpointsForResource(store.db, kind, resourceId);
    const evictedIds: string[] = [];
    const droppedPayloads: unknown[] = [];
    if (all.length > RESOURCE_CHECKPOINT_LIMIT) {
      const overflow = all.slice(RESOURCE_CHECKPOINT_LIMIT);
      const del = store.db.prepare('DELETE FROM app_metadata WHERE key=?');
      for (const item of overflow) {
        del.run(item.key);
        evictedIds.push(item.entry.id);
        const parsed = parseUndoModel(item.entry.payload);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          droppedPayloads.push(parsed);
        }
      }
      if (droppedPayloads.length > 0) {
        const retainedCheckpoints = collectRemainingCheckpointDecodedModels(
          store.db,
          kind,
          resourceId
        );
        cleanupDroppedUndoPayloadsInTransaction(store, kind, resourceId, droppedPayloads, [
          current,
          graph,
          retainedCheckpoints,
        ]);
      }
    }

    return {
      checkpoint: toSummary(stored),
      evictedIds,
      total: Math.min(all.length, RESOURCE_CHECKPOINT_LIMIT),
    };
  });
}

export function restoreResourceCheckpoint(
  store: Store,
  kind: ResourceKind,
  id: string | undefined,
  checkpointId: string,
  expectedRevision?: number
) {
  const resourceId = normalizeResourceId(kind, id);
  assertCheckpointMutable(kind, resourceId);
  return store.transaction(() => {
    const current = readForEdit(store, kind, resourceId);
    if (expectedRevision !== undefined) {
      assertRevision(current.revision, expectedRevision);
    }
    const key = resourceCheckpointKey(kind, resourceId, checkpointId);
    const row = store.db.prepare('SELECT value FROM app_metadata WHERE key=?').get(key) as
      | { value?: string }
      | undefined;
    const stored = parseStoredResourceCheckpoint(row?.value);
    const snapshot = stored ? extractLatestUndoSnapshot(stored.payload) : null;
    if (!stored || !snapshot) {
      throw new AppError(404, 'RESOURCE_CHECKPOINT_NOT_FOUND');
    }
    const previousGraph =
      kind === 'content' ? (exportPortableNarrativeGraph(store.db, resourceId) ?? null) : null;
    if (kind === 'content' && snapshot.hasGraphSnapshot) {
      replaceNarrativeGraphInTransaction(store, resourceId, snapshot.narrativeGraph);
    }
    const result = saveResource(
      store,
      {
        kind,
        id: resourceId,
        expectedRevision: current.revision,
        model: snapshot.model,
      },
      { previousGraphOverride: previousGraph, restoreCheckpoint: true }
    );
    return {
      ...result,
      restoredCheckpoint: toSummary(stored),
    };
  });
}

export function deleteResourceCheckpoint(
  store: Store,
  kind: ResourceKind,
  id: string | undefined,
  checkpointId: string
): { deleted: true; checkpointId: string; kind: ResourceKind; id: string } {
  const resourceId = normalizeResourceId(kind, id);
  return store.transaction(() => {
    const current = readForEdit(store, kind, resourceId);
    const key = resourceCheckpointKey(kind, resourceId, checkpointId);
    const row = store.db.prepare('SELECT value FROM app_metadata WHERE key=?').get(key) as
      | { value?: string }
      | undefined;
    const stored = parseStoredResourceCheckpoint(row?.value);
    if (!stored) {
      throw new AppError(404, 'RESOURCE_CHECKPOINT_NOT_FOUND');
    }
    store.db.prepare('DELETE FROM app_metadata WHERE key=?').run(key);
    const parsed = parseUndoModel(stored.payload);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const currentGraph =
        kind === 'content' ? (exportPortableNarrativeGraph(store.db, resourceId) ?? null) : null;
      const retainedCheckpoints = collectRemainingCheckpointDecodedModels(
        store.db,
        kind,
        resourceId
      );
      cleanupDroppedUndoPayloadsInTransaction(
        store,
        kind,
        resourceId,
        [parsed],
        [current, currentGraph, retainedCheckpoints]
      );
    }
    return { deleted: true as const, checkpointId, kind, id: resourceId };
  });
}
