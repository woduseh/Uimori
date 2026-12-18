import type { DatabaseSync } from 'node:sqlite';
import type { ResourceKind } from '../../core/resource-editing.js';
import { decodeUndoModel, parseUndoModel } from './undo-codec.js';

export const RESOURCE_CHECKPOINT_KEY_PREFIX = 'resource-checkpoint:';
export const RESOURCE_CHECKPOINT_LIMIT = 10;
export const RESOURCE_CHECKPOINT_LABEL_MAX_CHARS = 120;

const VALID_KINDS = new Set<ResourceKind>([
  'content',
  'prompt-preset',
  'prompt-workspace',
  'theme',
  'illustration-preset',
]);

export type StoredResourceCheckpoint = {
  version: 1;
  id: string;
  kind: ResourceKind;
  resourceId: string;
  label: string;
  sourceRevision: number;
  createdAt: string;
  payload: string;
};

export function resourceCheckpointKeyPrefix(kind: ResourceKind, resourceId: string): string {
  return `${RESOURCE_CHECKPOINT_KEY_PREFIX}${kind}:${encodeURIComponent(resourceId)}:`;
}

export function resourceCheckpointKey(
  kind: ResourceKind,
  resourceId: string,
  checkpointId: string
): string {
  return `${resourceCheckpointKeyPrefix(kind, resourceId)}${checkpointId}`;
}

export function parseResourceCheckpointKey(
  key: string
): { kind: ResourceKind; resourceId: string; checkpointId: string } | null {
  if (!key.startsWith(RESOURCE_CHECKPOINT_KEY_PREFIX)) return null;
  const rest = key.slice(RESOURCE_CHECKPOINT_KEY_PREFIX.length);
  const first = rest.indexOf(':');
  const last = rest.lastIndexOf(':');
  if (first <= 0 || last <= first + 1 || last >= rest.length - 1) return null;
  const kind = rest.slice(0, first) as ResourceKind;
  if (!VALID_KINDS.has(kind)) return null;
  const rawResourceId = rest.slice(first + 1, last);
  const checkpointId = rest.slice(last + 1);
  try {
    return { kind, resourceId: decodeURIComponent(rawResourceId), checkpointId };
  } catch {
    return null;
  }
}

export function parseStoredResourceCheckpoint(raw: unknown): StoredResourceCheckpoint | null {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<StoredResourceCheckpoint>;
    if (
      parsed &&
      parsed.version === 1 &&
      typeof parsed.id === 'string' &&
      typeof parsed.kind === 'string' &&
      VALID_KINDS.has(parsed.kind as ResourceKind) &&
      typeof parsed.resourceId === 'string' &&
      typeof parsed.label === 'string' &&
      typeof parsed.sourceRevision === 'number' &&
      typeof parsed.createdAt === 'string' &&
      typeof parsed.payload === 'string'
    ) {
      return parsed as StoredResourceCheckpoint;
    }
    return null;
  } catch {
    return null;
  }
}

export function loadCheckpointsForResource(
  db: DatabaseSync,
  kind: ResourceKind,
  resourceId: string
): { key: string; entry: StoredResourceCheckpoint }[] {
  const prefix = resourceCheckpointKeyPrefix(kind, resourceId);
  const rows = db
    .prepare('SELECT key, value FROM app_metadata WHERE key >= ? AND key < ?')
    .all(prefix, `${prefix}\uffff`) as { key: string; value: string }[];
  const items: { key: string; entry: StoredResourceCheckpoint }[] = [];
  for (const row of rows) {
    const entry = parseStoredResourceCheckpoint(row.value);
    if (entry && entry.kind === kind && entry.resourceId === resourceId) {
      items.push({ key: String(row.key), entry });
    }
  }
  items.sort((a, b) => {
    if (a.entry.createdAt !== b.entry.createdAt) {
      return b.entry.createdAt.localeCompare(a.entry.createdAt);
    }
    return b.entry.id.localeCompare(a.entry.id);
  });
  return items;
}

export function collectRemainingCheckpointDecodedModels(
  db: DatabaseSync,
  kind: ResourceKind,
  resourceId: string
): string[] {
  return loadCheckpointsForResource(db, kind, resourceId)
    .map(({ entry }) => decodeUndoModel(entry.payload))
    .filter((value): value is string => value !== null);
}

export function deleteAllResourceCheckpointsInTransaction(
  db: DatabaseSync,
  kind: ResourceKind,
  resourceId: string
): unknown[] {
  const prefix = resourceCheckpointKeyPrefix(kind, resourceId);
  const rows = db
    .prepare('SELECT key, value FROM app_metadata WHERE key >= ? AND key < ?')
    .all(prefix, `${prefix}\uffff`) as { key: string; value: string }[];
  const removedPayloads: unknown[] = [];
  if (!rows.length) return removedPayloads;
  const del = db.prepare('DELETE FROM app_metadata WHERE key=?');
  for (const row of rows) {
    del.run(row.key);
    const stored = parseStoredResourceCheckpoint(row.value);
    if (!stored) continue;
    const parsed = parseUndoModel(stored.payload);
    if (parsed !== null) removedPayloads.push(parsed);
  }
  return removedPayloads;
}
