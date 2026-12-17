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

export type SceneStateCheckpoint = {
  loreState?: { sourceId: string; body: string } | null;
  illustrationContinuity?: string | null;
  authorNotes?: { revision: number; notes: string; updatedAt: string } | null;
  variableState?: { revision: number; values: Record<string, string> } | null;
  workControls?: WorkValues;
  workControlsRevision?: number;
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

const checkpointKey = (chatId: string, sourceId: string) =>
  `scene-checkpoint:${chatId}:${sourceId}`;

function compareRows(a: SceneTreeRow, b: SceneTreeRow): number {
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function indexSceneTree(rows: SceneTreeRow[]) {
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

export function resolveWorkControlsAtRevision(
  store: Store,
  chatId: string,
  targetRevision: string | null,
  options: { profile?: ChatProfile } = {}
): WorkValues | null {
  const profile = options.profile ?? store.product.profile(chatId);
  const workSession = profile.workSession;
  if (!workSession?.fields.length) return null;

  const seen = new Set<string>();
  let cursor = targetRevision;
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor);
    const checkpoint = readSceneCheckpoint(store, chatId, cursor);
    if (checkpoint?.workControls !== undefined) {
      return normalizeWorkValues(workSession.fields, checkpoint.workControls);
    }
    const row = store.db
      .prepare('SELECT parent_revision AS parentRevision FROM sources WHERE id=? AND chat_id=?')
      .get(cursor, chatId) as { parentRevision: string | null } | undefined;
    cursor = row?.parentRevision ?? null;
  }

  const rootCheckpoint = readSceneCheckpoint(store, chatId, ROOT_SCENE_CHECKPOINT_ID);
  if (rootCheckpoint?.workControls !== undefined) {
    return normalizeWorkValues(workSession.fields, rootCheckpoint.workControls);
  }
  return normalizeWorkValues(workSession.fields, workSession.initialValues);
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
    captureSceneCheckpointInTransaction(store, chatId, sourceId);
    existing = readSceneCheckpoint(store, chatId, sourceId);
  }
  const payload: SceneStateCheckpoint = {
    ...(existing ?? {
      loreState: null,
      illustrationContinuity: null,
      capturedAt: new Date().toISOString(),
    }),
    workControls: structuredClone(workControls),
    workControlsRevision: revision,
  };
  store.db
    .prepare('INSERT OR REPLACE INTO app_metadata(key,value) VALUES(?,?)')
    .run(checkpointKey(chatId, sourceId), JSON.stringify(payload));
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

  let workControls: WorkValues | undefined;
  let workControlsRevision: number | undefined;
  if (existing?.workControls !== undefined) {
    workControls = structuredClone(existing.workControls);
    workControlsRevision = existing.workControlsRevision;
  } else if (options.inheritWorkControlsFrom !== undefined) {
    const inherited = resolveWorkControlsAtRevision(store, chatId, options.inheritWorkControlsFrom);
    if (inherited !== null) {
      workControls = structuredClone(inherited);
      workControlsRevision = 0;
    }
  }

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
    capturedAt: new Date().toISOString(),
  };

  store.db
    .prepare('INSERT OR REPLACE INTO app_metadata(key,value) VALUES(?,?)')
    .run(checkpointKey(chatId, sourceId), JSON.stringify(payload));
}

export function readSceneCheckpoint(
  store: Store,
  chatId: string,
  sourceId: string
): SceneStateCheckpoint | undefined {
  const row = store
    .stmt('SELECT value FROM app_metadata WHERE key=?')
    .get(checkpointKey(chatId, sourceId)) as { value: string } | undefined;
  if (!row) return undefined;
  try {
    return JSON.parse(String(row.value)) as SceneStateCheckpoint;
  } catch {
    return undefined;
  }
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
  const parentKey = targetRevision ?? ROOT_SCENE_CHECKPOINT_ID;
  const sceneCheckpoint = readSceneCheckpoint(store, chatId, parentKey);
  let values: Record<string, string>;
  if (sceneCheckpoint?.variableState !== undefined) {
    values = sceneCheckpoint.variableState
      ? validateChatVariableState(sceneCheckpoint.variableState).values
      : {};
  } else {
    const checkpoint = targetRevision
      ? store.db
          .prepare('SELECT body FROM chat_variable_outputs WHERE source_id=?')
          .get(targetRevision)
      : undefined;
    values = checkpoint
      ? validateChatVariableState(JSON.parse(String(checkpoint.body))).values
      : {};
  }
  return { revision, values };
}

export function reanchorSceneNotesInTransaction(
  store: Store,
  chatId: string,
  removedOnPath: ReadonlySet<string>,
  atRevision: string | null,
  retainedDescendants: ReadonlySet<string>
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

  const current = store.db
    .prepare('SELECT notes FROM chat_author_notes WHERE chat_id=?')
    .get(chatId);
  const notes = current && reanchor(String(current.notes));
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
    store
      .stmt('UPDATE app_metadata SET value=? WHERE key=?')
      .run(JSON.stringify(checkpoint), checkpointKey(chatId, sourceId));
  }
}

export function scrubDeletedScenesFromCheckpointsInTransaction(
  store: Store,
  chatId: string,
  deletedIds: ReadonlySet<string>,
  targetSourceIds: Iterable<string>
): void {
  if (!deletedIds.size) return;
  for (const sourceId of targetSourceIds) {
    const checkpoint = readSceneCheckpoint(store, chatId, sourceId);
    if (!checkpoint) continue;
    let changed = false;
    if (checkpoint.loreState && deletedIds.has(checkpoint.loreState.sourceId)) {
      checkpoint.loreState = null;
      changed = true;
    }
    if (typeof checkpoint.illustrationContinuity === 'string') {
      const parsed = parseStoredJson(
        checkpoint.illustrationContinuity,
        'scene-tree.continuity-parse'
      ) as
        | {
            revision?: number;
            notes?: { sourceId?: string | null }[];
            autoState?: { sourceId?: string };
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
          delete next.autoState;
          contChanged = true;
        }
        if (Array.isArray(parsed.notes)) {
          const filtered = parsed.notes.filter(
            (note) => !(note && typeof note.sourceId === 'string' && deletedIds.has(note.sourceId))
          );
          if (filtered.length !== parsed.notes.length) {
            next.notes = filtered;
            contChanged = true;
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
      store
        .stmt('UPDATE app_metadata SET value=? WHERE key=?')
        .run(JSON.stringify(checkpoint), checkpointKey(chatId, sourceId));
    }
  }
}

export function ensureSceneCheckpointInTransaction(
  store: Store,
  chatId: string,
  sourceId: string
): void {
  const existing = store.db
    .prepare('SELECT 1 FROM app_metadata WHERE key=?')
    .get(checkpointKey(chatId, sourceId));
  if (existing) return;
  if (sourceId === ROOT_SCENE_CHECKPOINT_ID) {
    captureSceneCheckpointInTransaction(store, chatId, sourceId, {
      inheritWorkControlsFrom: null,
    });
    return;
  }
  const row = store.db
    .prepare('SELECT parent_revision AS parentRevision FROM sources WHERE id=? AND chat_id=?')
    .get(sourceId, chatId) as { parentRevision: string | null } | undefined;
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
    ...(existing ?? {
      loreState: null,
      illustrationContinuity: null,
    }),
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
  store.db
    .prepare('INSERT OR REPLACE INTO app_metadata(key,value) VALUES(?,?)')
    .run(checkpointKey(chatId, sourceId), JSON.stringify(payload));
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
    return;
  }

  const checkpoint = readSceneCheckpoint(store, chatId, targetSourceId);

  if (checkpoint?.variableState !== undefined) {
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
  } else {
    const varOutput = store.db
      .prepare('SELECT body FROM chat_variable_outputs WHERE source_id=?')
      .get(targetSourceId) as { body: string } | undefined;
    if (varOutput) {
      const parsed = validateChatVariableState(JSON.parse(String(varOutput.body)));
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
  }

  if (!checkpoint) return;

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

  if (!options.preserveAuthorNotes && checkpoint.authorNotes !== undefined) {
    const currentNotes = store.db
      .prepare('SELECT revision, notes FROM chat_author_notes WHERE chat_id=?')
      .get(chatId) as { revision: number; notes: string } | undefined;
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
  }
}

function assertNoActiveRuns(store: Store, chatId: string): void {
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
