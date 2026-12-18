import type { FastifyInstance } from 'fastify';
import { chatEndpoints, type RewindBranch, type SelectBranch } from '#contracts';
import { chatOperations } from '#contracts/operations';
import type { SceneBranchInfo } from '../../core/types.js';
import type { ChatProfile } from '../../core/product.js';
import { validateChatVariableState } from '../../core/chat-variables.js';
import { normalizeWorkValues, type WorkValues } from '../../core/work-fields.js';
import { AppError } from '../app-errors.js';
import { registerEndpoint } from '../endpoint.js';
import { HttpError } from '../request-validation.js';
import type { Chat, Store } from '../store.js';
import { reportUnexpectedFailure, type UnexpectedFailureSite } from '../unexpected-failure.js';

export type SceneTreeRow = {
  id: string;
  parentRevision: string | null;
  createdAt: string;
};

export type SceneWriterWritebackReceipt = {
  ledgerEventIds: string[];
  previousWorkControls?: WorkValues | null;
  previousWorkControlsRevision?: number;
  previousWorkState?: Record<string, unknown> | null;
  previousWorkStateRevision?: number;
  appliedAt: string;
  undoneAt?: string | null;
};

export type SceneScriptTurnReceipt = {
  trigger: 'commit' | 'edit';
  baseWorkControls?: WorkValues | null;
  baseWorkControlsRevision?: number;
  baseWorkState?: Record<string, unknown> | null;
  baseWorkStateRevision?: number;
  appliedAt: string;
  error?: string | null;
};

export type SceneStateCheckpoint = {
  loreState?: { sourceId: string; body: string } | null;
  illustrationContinuity?: string | null;
  authorNotes?: { revision: number; notes: string; updatedAt: string } | null;
  variableState?: { revision: number; values: Record<string, string> } | null;
  workControls?: WorkValues;
  workControlsRevision?: number;
  workState?: Record<string, unknown>;
  workStateRevision?: number;
  contextCheckpointId?: string | null;
  writerWriteback?: SceneWriterWritebackReceipt | null;
  scriptReceipt?: SceneScriptTurnReceipt | null;
  capturedAt: string;
};

function parseStoredJson(text: string, site: UnexpectedFailureSite): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    reportUnexpectedFailure(site, error);
    return undefined;
  }
}

export const ROOT_SCENE_CHECKPOINT_ID = '__root__';

export function writeSceneCheckpointRow(
  store: Store,
  chatId: string,
  checkpointId: string,
  payload: SceneStateCheckpoint
): void {
  store.db
    .prepare(
      'INSERT OR REPLACE INTO scene_checkpoints(chat_id,checkpoint_id,body,updated_at) VALUES(?,?,?,?)'
    )
    .run(chatId, checkpointId, JSON.stringify(payload), payload.capturedAt);
}

function compareRows(a: SceneTreeRow, b: SceneTreeRow): number {
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export function indexSceneTree(rows: SceneTreeRow[]) {
  const byId = new Map<string, SceneTreeRow>();
  const childrenByParent = new Map<string | null, SceneTreeRow[]>();
  for (const row of rows) {
    byId.set(row.id, row);
    const children = childrenByParent.get(row.parentRevision);
    if (children) children.push(row);
    else childrenByParent.set(row.parentRevision, [row]);
  }
  for (const list of childrenByParent.values()) list.sort(compareRows);

  const leafMemo = new Map<string, string>();

  const latestLeaf = (startId: string): string => {
    const cached = leafMemo.get(startId);
    if (cached) return cached;
    const seen = new Set<string>();
    let current = startId;
    while (!seen.has(current)) {
      const memo = leafMemo.get(current);
      if (memo) {
        current = memo;
        break;
      }
      seen.add(current);
      const child = childrenByParent.get(current)?.at(-1);
      if (!child) break;
      current = child.id;
    }
    for (const id of seen) leafMemo.set(id, current);
    return current;
  };

  return { byId, childrenByParent, latestLeaf };
}

export function computeSceneBranchTree(
  rows: SceneTreeRow[],
  activeChain: string[]
): Record<string, SceneBranchInfo> {
  if (!rows.length || !activeChain.length) return {};

  const { byId, childrenByParent, latestLeaf } = indexSceneTree(rows);
  const result: Record<string, SceneBranchInfo> = {};
  const headId = activeChain[activeChain.length - 1];

  for (const sourceId of activeChain) {
    const row = byId.get(sourceId);
    if (!row) continue;
    const siblings = childrenByParent.get(row.parentRevision) ?? [row];
    const pos = siblings.findIndex((item) => item.id === sourceId);
    const hiddenKids = sourceId === headId ? (childrenByParent.get(sourceId) ?? []) : [];

    if (siblings.length <= 1 && hiddenKids.length === 0) continue;

    result[sourceId] = {
      index: Math.max(1, pos + 1),
      total: siblings.length,
      prevHeadRevision: pos > 0 ? latestLeaf(siblings[pos - 1]!.id) : null,
      nextHeadRevision:
        pos >= 0 && pos + 1 < siblings.length ? latestLeaf(siblings[pos + 1]!.id) : null,
      prevSiblingId: pos > 0 ? siblings[pos - 1]!.id : null,
      nextSiblingId: pos >= 0 && pos + 1 < siblings.length ? siblings[pos + 1]!.id : null,
      branchLeafRevision: latestLeaf(sourceId),
      ...(hiddenKids.length > 0
        ? {
            hiddenChildCount: hiddenKids.length,
            latestChildHeadRevision: latestLeaf(hiddenKids[hiddenKids.length - 1]!.id),
            latestChildId: hiddenKids[hiddenKids.length - 1]!.id,
          }
        : {}),
    };
  }

  return result;
}

export function buildSceneTreeResolver(store: Store, chatId: string) {
  const chatRow = store.db
    .prepare('SELECT head_revision AS headRevision FROM chats WHERE id=?')
    .get(chatId) as { headRevision: string | null } | undefined;
  const rows = store.db
    .prepare(
      'SELECT id, parent_revision AS parentRevision, created_at AS createdAt FROM sources WHERE chat_id=?'
    )
    .all(chatId) as SceneTreeRow[];

  const { byId, childrenByParent, latestLeaf } = indexSceneTree(rows);
  const activeChainSet = new Set<string>();
  let cursor = chatRow?.headRevision ?? null;
  while (cursor && !activeChainSet.has(cursor)) {
    activeChainSet.add(cursor);
    cursor = byId.get(cursor)?.parentRevision ?? null;
  }

  // Visit the current storyline before its alternatives, even for backdated imports.
  const readingOrder = new Map<string, number>();
  const stack: (string | null)[] = [null];
  while (stack.length) {
    const parent = stack.pop()!;
    if (parent !== null) {
      if (readingOrder.has(parent)) continue;
      readingOrder.set(parent, readingOrder.size);
    }
    const children = childrenByParent.get(parent);
    if (!children) continue;
    const active = children.find((row) => activeChainSet.has(row.id));
    for (const child of children) {
      if (child !== active) stack.push(child.id);
    }
    if (active) stack.push(active.id);
  }
  return (sourceId: string) => ({
    activeBranch: activeChainSet.has(sourceId),
    leafRevision: byId.has(sourceId) ? latestLeaf(sourceId) : sourceId,
    readingOrder: readingOrder.get(sourceId) ?? rows.length,
  });
}

export type CorruptCheckpointPolicy = 'throw' | 'report';

export type ReadSceneCheckpointOptions = {
  onCorrupt?: CorruptCheckpointPolicy;
  corruptIds?: string[];
};

function parseSceneCheckpointBody(
  chatId: string,
  checkpointId: string,
  rawBody: string,
  options: ReadSceneCheckpointOptions = {}
): SceneStateCheckpoint | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch (error) {
    reportUnexpectedFailure(
      'scene-tree.checkpoint-parse',
      new Error(`Corrupt scene_checkpoint JSON (${chatId}/${checkpointId})`, { cause: error })
    );
    options.corruptIds?.push(checkpointId);
    if (options.onCorrupt === 'report') return undefined;
    throw new AppError(500, 'SCENE_CHECKPOINT_CORRUPT');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    reportUnexpectedFailure(
      'scene-tree.checkpoint-parse',
      new Error(`Invalid scene_checkpoint payload type (${chatId}/${checkpointId})`)
    );
    options.corruptIds?.push(checkpointId);
    if (options.onCorrupt === 'report') return undefined;
    throw new AppError(500, 'SCENE_CHECKPOINT_CORRUPT');
  }
  return parsed as SceneStateCheckpoint;
}

export function collectAncestrySourceIds(
  store: Store,
  chatId: string,
  targetRevision: string | null
): string[] {
  if (!targetRevision) return [];
  const rows = store
    .stmt(
      `WITH RECURSIVE chain(id, parent, depth, path, cycle) AS (
        SELECT s.id, s.parent_revision, 0, char(31) || s.id || char(31), 0
        FROM sources s
        WHERE s.id = ? AND s.chat_id = ?
        UNION ALL
        SELECT p.id, p.parent_revision, c.depth + 1, c.path || p.id || char(31),
          CASE WHEN instr(c.path, char(31) || p.id || char(31)) > 0 THEN 1 ELSE 0 END
        FROM chain c
        JOIN sources p ON p.id = c.parent AND p.chat_id = ?
        WHERE c.cycle = 0 AND c.parent IS NOT NULL
      )
      SELECT id FROM chain WHERE cycle = 0 ORDER BY depth ASC`
    )
    .all(targetRevision, chatId, chatId) as { id: string }[];
  return rows.map((row) => row.id);
}

function readSceneCheckpointRawBatch(
  store: Store,
  chatId: string,
  keys: readonly string[]
): Map<string, string> {
  const uniqueKeys = [...new Set(keys)];
  const rawByKey = new Map<string, string>();
  if (uniqueKeys.length === 0) return rawByKey;
  const rows = store
    .stmt(
      'SELECT checkpoint_id AS checkpointId, body FROM scene_checkpoints WHERE chat_id=? AND checkpoint_id IN (SELECT value FROM json_each(?))'
    )
    .all(chatId, JSON.stringify(uniqueKeys)) as { checkpointId: string; body: string }[];
  for (const row of rows) {
    rawByKey.set(String(row.checkpointId), String(row.body));
  }
  return rawByKey;
}

export function isContextCheckpointValidForAncestry(
  store: Store,
  chatId: string,
  checkpointId: string,
  ancestrySet: ReadonlySet<string>,
  invalidatedSourceIds?: ReadonlySet<string>
): boolean {
  const row = store.db
    .prepare('SELECT plan FROM context_checkpoints WHERE id=? AND chat_id=?')
    .get(checkpointId, chatId) as { plan?: string } | undefined;
  if (!row || typeof row.plan !== 'string') return false;
  try {
    const plan = JSON.parse(row.plan) as {
      compacted?: { revision?: unknown }[];
    };
    if (!Array.isArray(plan.compacted)) return false;
    return plan.compacted.every(
      (entry) =>
        typeof entry?.revision === 'string' &&
        ancestrySet.has(entry.revision) &&
        !invalidatedSourceIds?.has(entry.revision)
    );
  } catch {
    return false;
  }
}

export function resolveEffectiveSceneCheckpoint(
  store: Store,
  chatId: string,
  targetRevision: string | null,
  options: { onCorrupt?: CorruptCheckpointPolicy } = {}
): {
  ancestrySet: ReadonlySet<string>;
  checkpoint: Partial<SceneStateCheckpoint>;
  corruptCheckpointIds: string[];
} {
  const chain = collectAncestrySourceIds(store, chatId, targetRevision);
  const ancestrySet = new Set(chain);
  const lookupOrder = [...chain, ROOT_SCENE_CHECKPOINT_ID];
  const rawByKey = readSceneCheckpointRawBatch(store, chatId, lookupOrder);
  const corruptCheckpointIds: string[] = [];

  const resolved: Partial<SceneStateCheckpoint> = {};
  for (const key of lookupOrder) {
    const raw = rawByKey.get(key);
    if (raw === undefined) continue;
    const cp = parseSceneCheckpointBody(chatId, key, raw, {
      onCorrupt: options.onCorrupt,
      corruptIds: corruptCheckpointIds,
    });
    if (!cp) continue;
    if (resolved.variableState === undefined && cp.variableState !== undefined) {
      resolved.variableState = cp.variableState
        ? validateChatVariableState(cp.variableState)
        : null;
    }
    if (resolved.authorNotes === undefined && cp.authorNotes !== undefined) {
      resolved.authorNotes = cp.authorNotes ? structuredClone(cp.authorNotes) : null;
    }
    if (resolved.loreState === undefined && cp.loreState !== undefined) {
      resolved.loreState =
        cp.loreState && ancestrySet.has(cp.loreState.sourceId)
          ? structuredClone(cp.loreState)
          : null;
    }
    if (resolved.illustrationContinuity === undefined && cp.illustrationContinuity !== undefined) {
      resolved.illustrationContinuity = cp.illustrationContinuity;
    }
    if (resolved.workControls === undefined && cp.workControls !== undefined) {
      resolved.workControls = structuredClone(cp.workControls);
      resolved.workControlsRevision = cp.workControlsRevision ?? 0;
    }
    if (resolved.workState === undefined && cp.workState !== undefined) {
      resolved.workState = structuredClone(cp.workState);
      resolved.workStateRevision = cp.workStateRevision ?? 0;
    }
    if (resolved.contextCheckpointId === undefined && cp.contextCheckpointId !== undefined) {
      if (cp.contextCheckpointId === null) {
        resolved.contextCheckpointId = null;
      } else if (
        isContextCheckpointValidForAncestry(store, chatId, cp.contextCheckpointId, ancestrySet)
      ) {
        resolved.contextCheckpointId = cp.contextCheckpointId;
      }
    }
    if (
      resolved.variableState !== undefined &&
      resolved.authorNotes !== undefined &&
      resolved.loreState !== undefined &&
      resolved.illustrationContinuity !== undefined &&
      resolved.workControls !== undefined &&
      resolved.workState !== undefined &&
      resolved.contextCheckpointId !== undefined
    ) {
      break;
    }
  }
  return { ancestrySet, checkpoint: resolved, corruptCheckpointIds };
}

export function resolveWorkControlsAtRevision(
  store: Store,
  chatId: string,
  targetRevision: string | null,
  options: {
    profile?: ChatProfile;
    checkpoint?: Partial<SceneStateCheckpoint>;
    onCorrupt?: CorruptCheckpointPolicy;
  } = {}
): WorkValues | null {
  const profile = options.profile ?? store.product.profile(chatId);
  const workSession = profile.workSession;
  if (!workSession?.fields.length) return null;

  const checkpoint =
    options.checkpoint ??
    resolveEffectiveSceneCheckpoint(store, chatId, targetRevision, {
      onCorrupt: options.onCorrupt,
    }).checkpoint;
  if (checkpoint.workControls !== undefined) {
    return normalizeWorkValues(workSession.fields, checkpoint.workControls);
  }
  return normalizeWorkValues(workSession.fields, workSession.initialValues);
}

export function resolveWorkStateAtRevision(
  store: Store,
  chatId: string,
  targetRevision: string | null,
  options: {
    checkpoint?: Partial<SceneStateCheckpoint>;
    onCorrupt?: CorruptCheckpointPolicy;
  } = {}
): { values: Record<string, unknown>; revision: number } {
  const checkpoint =
    options.checkpoint ??
    resolveEffectiveSceneCheckpoint(store, chatId, targetRevision, {
      onCorrupt: options.onCorrupt,
    }).checkpoint;
  return {
    values: checkpoint.workState ? structuredClone(checkpoint.workState) : {},
    revision: checkpoint.workStateRevision ?? 0,
  };
}

export function writeSceneCheckpointWorkControlsInTransaction(
  store: Store,
  chatId: string,
  sourceId: string,
  workControls: WorkValues,
  revision: number
): void {
  let existing = readSceneCheckpoint(store, chatId, sourceId);
  if (!existing) {
    ensureSceneCheckpointInTransaction(store, chatId, sourceId);
    existing = readSceneCheckpoint(store, chatId, sourceId);
  }
  const payload: SceneStateCheckpoint = {
    ...(existing ?? {
      capturedAt: new Date().toISOString(),
    }),
    workControls: structuredClone(workControls),
    workControlsRevision: revision,
  };
  writeSceneCheckpointRow(store, chatId, sourceId, payload);
}

export function writeSceneCheckpointWorkStateInTransaction(
  store: Store,
  chatId: string,
  sourceId: string,
  workState: Record<string, unknown>,
  revision: number
): void {
  let existing = readSceneCheckpoint(store, chatId, sourceId);
  if (!existing) {
    ensureSceneCheckpointInTransaction(store, chatId, sourceId);
    existing = readSceneCheckpoint(store, chatId, sourceId);
  }
  const payload: SceneStateCheckpoint = {
    ...(existing ?? {
      capturedAt: new Date().toISOString(),
    }),
    workState: structuredClone(workState),
    workStateRevision: revision,
  };
  writeSceneCheckpointRow(store, chatId, sourceId, payload);
}

export function writeSceneCheckpointContextHeadInTransaction(
  store: Store,
  chatId: string,
  sourceId: string,
  contextCheckpointId: string | null
): void {
  let existing = readSceneCheckpoint(store, chatId, sourceId);
  if (!existing) {
    ensureSceneCheckpointInTransaction(store, chatId, sourceId);
    existing = readSceneCheckpoint(store, chatId, sourceId);
  }
  const payload: SceneStateCheckpoint = {
    ...(existing ?? {
      capturedAt: new Date().toISOString(),
    }),
    contextCheckpointId,
  };
  writeSceneCheckpointRow(store, chatId, sourceId, payload);
}

export function inheritSceneCheckpointInTransaction(
  store: Store,
  chatId: string,
  targetSourceId: string,
  fromRevision: string | null
): void {
  const existing = readSceneCheckpoint(store, chatId, targetSourceId);
  const { checkpoint: inherited } = resolveEffectiveSceneCheckpoint(store, chatId, fromRevision);
  const inheritedControls =
    existing?.workControls !== undefined
      ? structuredClone(existing.workControls)
      : (inherited.workControls ??
        resolveWorkControlsAtRevision(store, chatId, fromRevision, { checkpoint: inherited }) ??
        undefined);
  const inheritedControlsRevision =
    existing?.workControls !== undefined ? (existing.workControlsRevision ?? 0) : 0;
  const inheritedWorkState =
    existing?.workState !== undefined
      ? structuredClone(existing.workState)
      : inherited.workState
        ? structuredClone(inherited.workState)
        : undefined;
  const inheritedWorkStateRevision =
    existing?.workState !== undefined ? (existing.workStateRevision ?? 0) : 0;

  const payload: SceneStateCheckpoint = {
    loreState: inherited.loreState ?? null,
    illustrationContinuity: inherited.illustrationContinuity ?? null,
    authorNotes: inherited.authorNotes ?? null,
    variableState: inherited.variableState ?? null,
    ...(inheritedControls !== undefined
      ? { workControls: inheritedControls, workControlsRevision: inheritedControlsRevision }
      : {}),
    ...(inheritedWorkState !== undefined
      ? { workState: inheritedWorkState, workStateRevision: inheritedWorkStateRevision }
      : {}),
    ...(inherited.contextCheckpointId !== undefined
      ? { contextCheckpointId: inherited.contextCheckpointId }
      : {}),
    ...(existing?.writerWriteback !== undefined
      ? { writerWriteback: existing.writerWriteback }
      : {}),
    capturedAt: new Date().toISOString(),
  };
  writeSceneCheckpointRow(store, chatId, targetSourceId, payload);
}

export function captureSceneCheckpointInTransaction(
  store: Store,
  chatId: string,
  sourceId: string,
  options: { inheritWorkControlsFrom?: string | null } = {}
): void {
  const existing = readSceneCheckpoint(store, chatId, sourceId);
  const lore = store.db
    .prepare('SELECT source_id AS sourceId, body FROM chat_lore_state WHERE chat_id=?')
    .get(chatId) as { sourceId: string; body: string } | undefined;
  const continuity = store.db
    .prepare('SELECT body FROM illustration_continuity WHERE chat_id=?')
    .get(chatId) as { body: string } | undefined;
  const authorNotes = store.db
    .prepare(
      'SELECT revision, notes, updated_at AS updatedAt FROM chat_author_notes WHERE chat_id=?'
    )
    .get(chatId) as { revision: number; notes: string; updatedAt: string } | undefined;
  const varRow = store.db
    .prepare('SELECT revision, values_json AS valuesJson FROM chat_variable_states WHERE chat_id=?')
    .get(chatId) as { revision: number; valuesJson: string } | undefined;
  const contextHeadRow = store.db
    .prepare('SELECT checkpoint_id AS checkpointId FROM context_heads WHERE scope_key=?')
    .get(`chat:${chatId}`) as { checkpointId: string | null } | undefined;

  const needsInheritedControls =
    existing?.workControls === undefined && options.inheritWorkControlsFrom !== undefined;
  const needsInheritedState =
    existing?.workState === undefined && options.inheritWorkControlsFrom !== undefined;
  const inheritedCheckpoint =
    needsInheritedControls || needsInheritedState
      ? resolveEffectiveSceneCheckpoint(store, chatId, options.inheritWorkControlsFrom ?? null)
          .checkpoint
      : undefined;

  let workControls: WorkValues | undefined;
  let workControlsRevision: number | undefined;
  if (existing?.workControls !== undefined) {
    workControls = structuredClone(existing.workControls);
    workControlsRevision = existing.workControlsRevision;
  } else if (needsInheritedControls) {
    const inherited = resolveWorkControlsAtRevision(
      store,
      chatId,
      options.inheritWorkControlsFrom ?? null,
      { checkpoint: inheritedCheckpoint }
    );
    if (inherited !== null) {
      workControls = structuredClone(inherited);
      workControlsRevision = 0;
    }
  }

  let workState: Record<string, unknown> | undefined;
  let workStateRevision: number | undefined;
  if (existing?.workState !== undefined) {
    workState = structuredClone(existing.workState);
    workStateRevision = existing.workStateRevision;
  } else if (needsInheritedState) {
    const inheritedState = resolveWorkStateAtRevision(
      store,
      chatId,
      options.inheritWorkControlsFrom ?? null,
      { checkpoint: inheritedCheckpoint }
    );
    if (Object.keys(inheritedState.values).length > 0 || inheritedState.revision > 0) {
      workState = inheritedState.values;
      workStateRevision = 0;
    }
  }

  const contextCheckpointId =
    contextHeadRow !== undefined
      ? (contextHeadRow.checkpointId ?? null)
      : existing?.contextCheckpointId;

  const payload: SceneStateCheckpoint = {
    loreState: lore ? { sourceId: String(lore.sourceId), body: String(lore.body) } : null,
    illustrationContinuity: continuity ? String(continuity.body) : null,
    authorNotes: authorNotes
      ? {
          revision: Number(authorNotes.revision),
          notes: String(authorNotes.notes),
          updatedAt: String(authorNotes.updatedAt),
        }
      : null,
    variableState: varRow
      ? validateChatVariableState({
          revision: Number(varRow.revision),
          values: JSON.parse(String(varRow.valuesJson)),
        })
      : null,
    ...(workControls !== undefined ? { workControls } : {}),
    ...(workControlsRevision !== undefined ? { workControlsRevision } : {}),
    ...(workState !== undefined ? { workState } : {}),
    ...(workStateRevision !== undefined ? { workStateRevision } : {}),
    ...(contextCheckpointId !== undefined ? { contextCheckpointId } : {}),
    ...(existing?.writerWriteback !== undefined
      ? { writerWriteback: existing.writerWriteback }
      : {}),
    capturedAt: new Date().toISOString(),
  };

  writeSceneCheckpointRow(store, chatId, sourceId, payload);
}

export function readSceneCheckpoint(
  store: Store,
  chatId: string,
  sourceId: string,
  options: ReadSceneCheckpointOptions = {}
): SceneStateCheckpoint | undefined {
  const row = store
    .stmt('SELECT body FROM scene_checkpoints WHERE chat_id=? AND checkpoint_id=?')
    .get(chatId, sourceId) as { body: string } | undefined;
  if (!row) return undefined;
  return parseSceneCheckpointBody(chatId, sourceId, String(row.body), options);
}

export function readVariableCheckpointState(
  store: Store,
  chatId: string,
  targetRevision: string | null
): { revision: number; values: Record<string, string> } {
  const liveRow = store.db
    .prepare('SELECT revision FROM chat_variable_states WHERE chat_id=?')
    .get(chatId) as { revision?: number } | undefined;
  const revision = liveRow ? Number(liveRow.revision) : 0;
  const { checkpoint } = resolveEffectiveSceneCheckpoint(store, chatId, targetRevision);
  const values = checkpoint.variableState
    ? validateChatVariableState(checkpoint.variableState).values
    : {};
  return { revision, values };
}

export function reanchorSceneNotesInTransaction(
  store: Store,
  chatId: string,
  removedOnPath: ReadonlySet<string>,
  atRevision: string | null,
  retainedDescendants: ReadonlySet<string>,
  options: { liveNotesMode?: 'reanchor' | 'remove' } = {}
): void {
  const atHash = atRevision ? store.sourceMetadata(atRevision).hash : null;
  const updatedAt = new Date().toISOString();
  const reanchor = (raw: string) => {
    const notes = parseStoredJson(raw, 'scene-tree.author-notes-parse');
    if (!Array.isArray(notes)) return;
    let changed = false;
    for (const note of notes) {
      if (note?.chatId !== chatId || !removedOnPath.has(note.atRevision)) continue;
      note.atRevision = atRevision;
      note.atHash = atHash;
      changed = true;
    }
    return changed ? JSON.stringify(notes) : undefined;
  };
  const removeTargeted = (raw: string) => {
    const notes = parseStoredJson(raw, 'scene-tree.author-notes-parse');
    if (!Array.isArray(notes)) return;
    const filtered = notes.filter(
      (note) => !(note?.chatId === chatId && removedOnPath.has(note.atRevision))
    );
    return filtered.length !== notes.length ? JSON.stringify(filtered) : undefined;
  };

  const current = store.db
    .prepare('SELECT notes FROM chat_author_notes WHERE chat_id=?')
    .get(chatId);
  const notes =
    current &&
    (options.liveNotesMode === 'remove'
      ? removeTargeted(String(current.notes))
      : reanchor(String(current.notes)));
  if (notes) {
    store.db
      .prepare(
        'UPDATE chat_author_notes SET revision=revision+1, notes=?, updated_at=? WHERE chat_id=?'
      )
      .run(notes, updatedAt, chatId);
    store.event(chatId, 'context.notes.updated', chatId);
  }

  for (const sourceId of retainedDescendants) {
    const checkpoint = readSceneCheckpoint(store, chatId, sourceId);
    if (!checkpoint?.authorNotes) continue;
    const next = reanchor(checkpoint.authorNotes.notes);
    if (!next) continue;
    checkpoint.authorNotes = {
      revision: checkpoint.authorNotes.revision + 1,
      notes: next,
      updatedAt,
    };
    writeSceneCheckpointRow(store, chatId, sourceId, checkpoint);
  }
}

export function scrubDeletedScenesFromCheckpointsInTransaction(
  store: Store,
  chatId: string,
  deletedIds: ReadonlySet<string>,
  targetSourceIds: Iterable<string>,
  options: {
    remapToSourceId?: string | null;
    invalidatedSourceIds?: ReadonlySet<string>;
  } = {}
): void {
  if (!deletedIds.size && !options.invalidatedSourceIds?.size) return;
  const remapTo = options.remapToSourceId ?? null;
  for (const sourceId of targetSourceIds) {
    const checkpoint = readSceneCheckpoint(store, chatId, sourceId);
    if (!checkpoint) continue;
    let changed = false;
    if (checkpoint.loreState && deletedIds.has(checkpoint.loreState.sourceId)) {
      checkpoint.loreState = remapTo ? { ...checkpoint.loreState, sourceId: remapTo } : null;
      changed = true;
    }
    if (typeof checkpoint.contextCheckpointId === 'string') {
      const ancestrySet = new Set(collectAncestrySourceIds(store, chatId, sourceId));
      if (
        !isContextCheckpointValidForAncestry(
          store,
          chatId,
          checkpoint.contextCheckpointId,
          ancestrySet,
          options.invalidatedSourceIds
        )
      ) {
        checkpoint.contextCheckpointId = null;
        changed = true;
      }
    }
    if (typeof checkpoint.illustrationContinuity === 'string' && deletedIds.size > 0) {
      const parsed = parseStoredJson(
        checkpoint.illustrationContinuity,
        'scene-tree.continuity-parse'
      ) as
        | {
            revision?: number;
            notes?: { sourceId?: string | null; sourceIds?: string[] }[];
            autoState?: { sourceId?: string; summary?: string; updatedAt?: string };
          }
        | undefined;
      if (parsed && typeof parsed === 'object') {
        let contChanged = false;
        const next: Record<string, unknown> = { ...parsed };
        if (
          parsed.autoState &&
          typeof parsed.autoState.sourceId === 'string' &&
          deletedIds.has(parsed.autoState.sourceId)
        ) {
          if (remapTo) {
            next.autoState = { ...parsed.autoState, sourceId: remapTo };
          } else {
            delete next.autoState;
          }
          contChanged = true;
        }
        if (Array.isArray(parsed.notes)) {
          const nextNotes = parsed.notes.flatMap((note) => {
            if (!note || typeof note !== 'object') return [note];
            if (Array.isArray(note.sourceIds)) {
              if (!note.sourceIds.some((id) => deletedIds.has(id))) return [note];
              contChanged = true;
              if (remapTo) {
                return [
                  {
                    ...note,
                    sourceIds: [
                      ...new Set(note.sourceIds.map((id) => (deletedIds.has(id) ? remapTo : id))),
                    ],
                  },
                ];
              }
              const remaining = note.sourceIds.filter((id) => !deletedIds.has(id));
              return remaining.length ? [{ ...note, sourceIds: remaining }] : [];
            }
            if (typeof note.sourceId === 'string' && deletedIds.has(note.sourceId)) {
              contChanged = true;
              return remapTo ? [{ ...note, sourceId: remapTo }] : [];
            }
            return [note];
          });
          if (contChanged) {
            next.notes = nextNotes;
          }
        }
        if (contChanged) {
          const hasNotes = Array.isArray(next.notes) && next.notes.length > 0;
          checkpoint.illustrationContinuity =
            hasNotes || next.autoState !== undefined ? JSON.stringify(next) : null;
          changed = true;
        }
      }
    }
    if (changed) {
      writeSceneCheckpointRow(store, chatId, sourceId, checkpoint);
    }
  }
}

export function ensureSceneCheckpointInTransaction(
  store: Store,
  chatId: string,
  sourceId: string
): void {
  const existing = store.db
    .prepare('SELECT 1 FROM scene_checkpoints WHERE chat_id=? AND checkpoint_id=?')
    .get(chatId, sourceId);
  if (existing) return;
  if (sourceId === ROOT_SCENE_CHECKPOINT_ID) {
    captureSceneCheckpointInTransaction(store, chatId, sourceId, {
      inheritWorkControlsFrom: null,
    });
    return;
  }
  const chatRow = store.db
    .prepare('SELECT head_revision AS headRevision FROM chats WHERE id=?')
    .get(chatId) as { headRevision: string | null } | undefined;
  const row = store.db
    .prepare('SELECT parent_revision AS parentRevision FROM sources WHERE id=? AND chat_id=?')
    .get(sourceId, chatId) as { parentRevision: string | null } | undefined;
  if (chatRow && chatRow.headRevision !== sourceId) {
    inheritSceneCheckpointInTransaction(store, chatId, sourceId, row?.parentRevision ?? null);
    return;
  }
  captureSceneCheckpointInTransaction(store, chatId, sourceId, {
    ...(row ? { inheritWorkControlsFrom: row.parentRevision ?? null } : {}),
  });
}

export function updateSceneCheckpointVariableStateInTransaction(
  store: Store,
  chatId: string,
  sourceId: string,
  variableState: { revision: number; values: Record<string, string> } | null,
  authorNotes?: { revision: number; notes: string; updatedAt: string } | null,
  workControls?: WorkValues,
  workControlsRevision?: number
): void {
  const existing = readSceneCheckpoint(store, chatId, sourceId);
  const payload: SceneStateCheckpoint = {
    ...(existing ?? {}),
    ...(authorNotes !== undefined ? { authorNotes } : {}),
    ...(workControls !== undefined
      ? {
          workControls: structuredClone(workControls),
          workControlsRevision: workControlsRevision ?? existing?.workControlsRevision ?? 0,
        }
      : {}),
    variableState: variableState ? validateChatVariableState(variableState) : null,
    capturedAt: existing?.capturedAt ?? new Date().toISOString(),
  };
  writeSceneCheckpointRow(store, chatId, sourceId, payload);
}

function restoreContextHeadForBranchInTransaction(
  store: Store,
  chatId: string,
  ancestrySet: ReadonlySet<string>,
  resolvedContextCheckpointId: string | null | undefined
): void {
  const scopeKey = `chat:${chatId}`;
  const currentHead = store.db
    .prepare('SELECT revision, checkpoint_id AS checkpointId FROM context_heads WHERE scope_key=?')
    .get(scopeKey) as { revision: number; checkpointId: string | null } | undefined;

  let desiredCheckpointId: string | null | undefined = resolvedContextCheckpointId;
  if (desiredCheckpointId === undefined) {
    if (!currentHead?.checkpointId) return;
    desiredCheckpointId = isContextCheckpointValidForAncestry(
      store,
      chatId,
      currentHead.checkpointId,
      ancestrySet
    )
      ? currentHead.checkpointId
      : null;
  }

  const currentId = currentHead?.checkpointId ?? null;
  if (currentId === desiredCheckpointId) return;
  const nextRevision = (currentHead ? Number(currentHead.revision) : 0) + 1;
  store.db
    .prepare(
      'INSERT INTO context_heads(scope_key,chat_id,revision,checkpoint_id) VALUES(?,?,?,?) ON CONFLICT(scope_key) DO UPDATE SET revision=excluded.revision,checkpoint_id=excluded.checkpoint_id'
    )
    .run(scopeKey, chatId, nextRevision, desiredCheckpointId);
  store.event(chatId, 'context.updated', chatId);
}

export function restoreSceneCheckpointInTransaction(
  store: Store,
  chatId: string,
  targetSourceId: string | null,
  options: { preserveAuthorNotes?: boolean } = {}
): void {
  const varStateRow = store.db
    .prepare('SELECT revision FROM chat_variable_states WHERE chat_id=?')
    .get(chatId) as { revision: number } | undefined;
  const currentVarRev = varStateRow ? Number(varStateRow.revision) : 0;

  if (!targetSourceId) {
    const rootCheckpoint = readSceneCheckpoint(store, chatId, ROOT_SCENE_CHECKPOINT_ID);
    const rootVars = rootCheckpoint?.variableState
      ? validateChatVariableState(rootCheckpoint.variableState)
      : null;
    if (rootVars) {
      store.db
        .prepare(
          'INSERT INTO chat_variable_states(chat_id,revision,values_json) VALUES(?,?,?) ON CONFLICT(chat_id) DO UPDATE SET revision=excluded.revision,values_json=excluded.values_json'
        )
        .run(
          chatId,
          Math.max(currentVarRev + 1, rootVars.revision),
          JSON.stringify(rootVars.values)
        );
    } else if (varStateRow) {
      store.db
        .prepare('UPDATE chat_variable_states SET revision=?, values_json=? WHERE chat_id=?')
        .run(currentVarRev + 1, '{}', chatId);
    }
    store.db.prepare('DELETE FROM chat_lore_state WHERE chat_id=?').run(chatId);
    if (!options.preserveAuthorNotes) {
      const currentNotesRow = store.db
        .prepare('SELECT revision, notes FROM chat_author_notes WHERE chat_id=?')
        .get(chatId) as { revision: number; notes: string } | undefined;
      const parsedCurrent = currentNotesRow
        ? parseStoredJson(String(currentNotesRow.notes), 'scene-tree.author-notes-parse')
        : undefined;
      if (currentNotesRow && !Array.isArray(parsedCurrent)) {
        // Leave unreadable author-notes JSON untouched so restore fails safely without clobbering user data.
      } else if (rootCheckpoint?.authorNotes !== undefined) {
        if (rootCheckpoint.authorNotes) {
          if (
            !currentNotesRow ||
            String(currentNotesRow.notes) !== rootCheckpoint.authorNotes.notes
          ) {
            const nextRev = Math.max(
              (currentNotesRow ? Number(currentNotesRow.revision) : 0) + 1,
              rootCheckpoint.authorNotes.revision
            );
            store.db
              .prepare(
                'INSERT INTO chat_author_notes(chat_id,revision,notes,updated_at) VALUES(?,?,?,?) ON CONFLICT(chat_id) DO UPDATE SET revision=excluded.revision,notes=excluded.notes,updated_at=excluded.updated_at'
              )
              .run(
                chatId,
                nextRev,
                rootCheckpoint.authorNotes.notes,
                rootCheckpoint.authorNotes.updatedAt
              );
            store.event(chatId, 'context.notes.updated', chatId);
          }
        } else if (currentNotesRow && String(currentNotesRow.notes) !== '[]') {
          store.db
            .prepare(
              'UPDATE chat_author_notes SET revision=?, notes=?, updated_at=? WHERE chat_id=?'
            )
            .run(Number(currentNotesRow.revision) + 1, '[]', new Date().toISOString(), chatId);
          store.event(chatId, 'context.notes.updated', chatId);
        }
      } else if (currentNotesRow && Array.isArray(parsedCurrent)) {
        const nextJson = JSON.stringify(
          parsedCurrent.filter(
            (entry) => entry && typeof entry === 'object' && entry.atRevision === null
          )
        );
        if (nextJson !== String(currentNotesRow.notes)) {
          store.db
            .prepare(
              'UPDATE chat_author_notes SET revision=?, notes=?, updated_at=? WHERE chat_id=?'
            )
            .run(Number(currentNotesRow.revision) + 1, nextJson, new Date().toISOString(), chatId);
          store.event(chatId, 'context.notes.updated', chatId);
        }
      }
    }
    const contRow = store.db
      .prepare('SELECT body FROM illustration_continuity WHERE chat_id=?')
      .get(chatId) as { body: string } | undefined;
    const continuity = contRow
      ? (parseStoredJson(String(contRow.body), 'scene-tree.continuity-parse') as
          | { revision?: number; notes?: unknown[]; autoState?: unknown }
          | undefined)
      : undefined;
    if (continuity && typeof continuity === 'object' && continuity.autoState !== undefined) {
      const { autoState: _removed, ...rest } = continuity;
      if (Array.isArray(rest.notes) && rest.notes.length > 0) {
        store.db
          .prepare('UPDATE illustration_continuity SET body=? WHERE chat_id=?')
          .run(JSON.stringify(rest), chatId);
      } else {
        store.db.prepare('DELETE FROM illustration_continuity WHERE chat_id=?').run(chatId);
      }
    }
    const emptyAncestry = new Set<string>();
    const rootContextId =
      rootCheckpoint?.contextCheckpointId &&
      isContextCheckpointValidForAncestry(
        store,
        chatId,
        rootCheckpoint.contextCheckpointId,
        emptyAncestry
      )
        ? rootCheckpoint.contextCheckpointId
        : rootCheckpoint?.contextCheckpointId === null
          ? null
          : undefined;
    restoreContextHeadForBranchInTransaction(store, chatId, emptyAncestry, rootContextId);
    return;
  }

  const { ancestrySet, checkpoint } = resolveEffectiveSceneCheckpoint(
    store,
    chatId,
    targetSourceId
  );

  if (checkpoint.variableState) {
    const parsed = validateChatVariableState(checkpoint.variableState);
    store.db
      .prepare(
        'INSERT INTO chat_variable_states(chat_id,revision,values_json) VALUES(?,?,?) ON CONFLICT(chat_id) DO UPDATE SET revision=excluded.revision,values_json=excluded.values_json'
      )
      .run(chatId, Math.max(currentVarRev + 1, parsed.revision), JSON.stringify(parsed.values));
  } else if (varStateRow) {
    store.db
      .prepare('UPDATE chat_variable_states SET revision=?, values_json=? WHERE chat_id=?')
      .run(currentVarRev + 1, '{}', chatId);
  }

  if (checkpoint.loreState) {
    const sourceExists = store.db
      .prepare('SELECT 1 FROM sources WHERE id=? AND chat_id=?')
      .get(checkpoint.loreState.sourceId, chatId);
    if (sourceExists) {
      store.db
        .prepare(
          'INSERT INTO chat_lore_state(chat_id,source_id,body) VALUES(?,?,?) ON CONFLICT(chat_id) DO UPDATE SET source_id=excluded.source_id,body=excluded.body'
        )
        .run(chatId, checkpoint.loreState.sourceId, checkpoint.loreState.body);
    } else {
      store.db.prepare('DELETE FROM chat_lore_state WHERE chat_id=?').run(chatId);
    }
  } else if (checkpoint.loreState === null) {
    store.db.prepare('DELETE FROM chat_lore_state WHERE chat_id=?').run(chatId);
  }

  if (typeof checkpoint.illustrationContinuity === 'string') {
    store.db
      .prepare(
        'INSERT INTO illustration_continuity(chat_id,body) VALUES(?,?) ON CONFLICT(chat_id) DO UPDATE SET body=excluded.body'
      )
      .run(chatId, checkpoint.illustrationContinuity);
  } else if (checkpoint.illustrationContinuity === null) {
    store.db.prepare('DELETE FROM illustration_continuity WHERE chat_id=?').run(chatId);
  }

  if (!options.preserveAuthorNotes) {
    const currentNotes = store.db
      .prepare('SELECT revision, notes FROM chat_author_notes WHERE chat_id=?')
      .get(chatId) as { revision: number; notes: string } | undefined;
    if (checkpoint.authorNotes !== undefined) {
      if (checkpoint.authorNotes) {
        if (!currentNotes || String(currentNotes.notes) !== checkpoint.authorNotes.notes) {
          const nextRev = Math.max(
            (currentNotes ? Number(currentNotes.revision) : 0) + 1,
            checkpoint.authorNotes.revision
          );
          store.db
            .prepare(
              'INSERT INTO chat_author_notes(chat_id,revision,notes,updated_at) VALUES(?,?,?,?) ON CONFLICT(chat_id) DO UPDATE SET revision=excluded.revision,notes=excluded.notes,updated_at=excluded.updated_at'
            )
            .run(chatId, nextRev, checkpoint.authorNotes.notes, checkpoint.authorNotes.updatedAt);
          store.event(chatId, 'context.notes.updated', chatId);
        }
      } else if (currentNotes && String(currentNotes.notes) !== '[]') {
        store.db
          .prepare('UPDATE chat_author_notes SET revision=?, notes=?, updated_at=? WHERE chat_id=?')
          .run(Number(currentNotes.revision) + 1, '[]', new Date().toISOString(), chatId);
        store.event(chatId, 'context.notes.updated', chatId);
      }
    } else if (currentNotes) {
      const parsedCurrent = parseStoredJson(
        String(currentNotes.notes),
        'scene-tree.author-notes-parse'
      );
      if (Array.isArray(parsedCurrent)) {
        const nextJson = JSON.stringify(
          parsedCurrent.filter(
            (entry) =>
              entry &&
              typeof entry === 'object' &&
              (entry.atRevision === null ||
                (typeof entry.atRevision === 'string' && ancestrySet.has(entry.atRevision)))
          )
        );
        if (nextJson !== String(currentNotes.notes)) {
          store.db
            .prepare(
              'UPDATE chat_author_notes SET revision=?, notes=?, updated_at=? WHERE chat_id=?'
            )
            .run(Number(currentNotes.revision) + 1, nextJson, new Date().toISOString(), chatId);
          store.event(chatId, 'context.notes.updated', chatId);
        }
      }
    }
  }

  restoreContextHeadForBranchInTransaction(
    store,
    chatId,
    ancestrySet,
    checkpoint.contextCheckpointId
  );
}

export function assertNoActiveRuns(store: Store, chatId: string): void {
  const active = store.db
    .prepare("SELECT 1 FROM runs WHERE chat_id=? AND status IN ('queued','running') LIMIT 1")
    .get(chatId);
  if (active) throw new HttpError(409, 'RUN_ACTIVE');
}

export function selectChatBranch(
  store: Store,
  chatId: string,
  { targetHeadRevision, expectedHeadRevision }: Omit<SelectBranch, 'chatId'>
): Chat {
  return store.transaction(() => {
    const chat = store.writableChat(chatId);
    assertNoActiveRuns(store, chatId);
    if (expectedHeadRevision !== undefined && chat.headRevision !== expectedHeadRevision) {
      throw new AppError(409, 'REVISION_CONFLICT');
    }
    const target = store.db
      .prepare('SELECT id FROM sources WHERE id=? AND chat_id=?')
      .get(targetHeadRevision, chatId);
    if (!target) throw new HttpError(404, 'Target branch scene is not in this chat');

    if (chat.headRevision === targetHeadRevision) {
      return store.chat(chatId);
    }

    captureSceneCheckpointInTransaction(
      store,
      chatId,
      chat.headRevision ?? ROOT_SCENE_CHECKPOINT_ID
    );
    store.db.prepare('UPDATE chats SET head_revision=? WHERE id=?').run(targetHeadRevision, chatId);
    restoreSceneCheckpointInTransaction(store, chatId, targetHeadRevision);
    store.event(chatId, 'chat.branch-switched', targetHeadRevision);
    return store.chat(chatId);
  });
}

export function rewindChatBranch(
  store: Store,
  chatId: string,
  { toSourceId, expectedHeadRevision }: Omit<RewindBranch, 'chatId'>
): Chat {
  return store.transaction(() => {
    const chat = store.writableChat(chatId);
    assertNoActiveRuns(store, chatId);
    if (expectedHeadRevision !== undefined && chat.headRevision !== expectedHeadRevision) {
      throw new AppError(409, 'REVISION_CONFLICT');
    }
    if (toSourceId !== null) {
      const target = store.db
        .prepare('SELECT id FROM sources WHERE id=? AND chat_id=?')
        .get(toSourceId, chatId);
      if (!target) throw new HttpError(404, 'Rewind target scene is not in this chat');
    }

    if (chat.headRevision === toSourceId) {
      return store.chat(chatId);
    }

    captureSceneCheckpointInTransaction(
      store,
      chatId,
      chat.headRevision ?? ROOT_SCENE_CHECKPOINT_ID
    );
    store.db.prepare('UPDATE chats SET head_revision=? WHERE id=?').run(toSourceId, chatId);
    restoreSceneCheckpointInTransaction(store, chatId, toSourceId);
    store.event(chatId, 'chat.branch-rewound', toSourceId ?? '');
    return store.chat(chatId);
  });
}

export function sceneTreeRoutes(
  app: FastifyInstance,
  store: Store,
  publish: (chatId: string) => void
) {
  registerEndpoint(
    app,
    chatEndpoints.selectBranch,
    chatOperations.selectBranch,
    ({ chatId, ...input }) => {
      const chat = selectChatBranch(store, chatId, input);
      publish(chatId);
      return chat;
    }
  );
  registerEndpoint(
    app,
    chatEndpoints.rewindBranch,
    chatOperations.rewindBranch,
    ({ chatId, ...input }) => {
      const chat = rewindChatBranch(store, chatId, input);
      publish(chatId);
      return chat;
    }
  );
}
