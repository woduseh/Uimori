import type { FastifyInstance } from 'fastify';
import { chatEndpoints, type RewindBranch, type SelectBranch } from '#contracts';
import { chatOperations } from '#contracts/operations';
import type { SceneBranchInfo } from '../../core/types.js';
import { validateChatVariableState } from '../../core/chat-variables.js';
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

type SceneStateCheckpoint = {
  loreState?: { sourceId: string; body: string } | null;
  illustrationContinuity?: string | null;
  authorNotes?: { revision: number; notes: string; updatedAt: string } | null;
  variableState?: { revision: number; values: Record<string, string> } | null;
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

const ROOT_KEY = '__root__';
const checkpointKey = (chatId: string, sourceId: string) =>
  `scene-checkpoint:${chatId}:${sourceId}`;

function compareRows(a: SceneTreeRow, b: SceneTreeRow): number {
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export function computeSceneBranchTree(
  rows: SceneTreeRow[],
  activeChain: string[]
): Record<string, SceneBranchInfo> {
  if (!rows.length || !activeChain.length) return {};

  const childrenByParent = new Map<string, SceneTreeRow[]>();
  for (const row of rows) {
    const key = row.parentRevision ?? ROOT_KEY;
    const list = childrenByParent.get(key) ?? [];
    list.push(row);
    childrenByParent.set(key, list);
  }
  for (const list of childrenByParent.values()) list.sort(compareRows);

  const byId = new Map(rows.map((row) => [row.id, row]));
  const leafMemo = new Map<string, string>();

  const latestLeaf = (startId: string): string => {
    const cached = leafMemo.get(startId);
    if (cached) return cached;
    const visited: string[] = [];
    const seen = new Set<string>();
    let current = startId;
    while (!seen.has(current)) {
      const memo = leafMemo.get(current);
      if (memo) {
        current = memo;
        break;
      }
      seen.add(current);
      visited.push(current);
      const kids = childrenByParent.get(current);
      if (!kids?.length) break;
      current = kids[kids.length - 1]!.id;
    }
    for (const id of visited) leafMemo.set(id, current);
    return current;
  };

  const result: Record<string, SceneBranchInfo> = {};
  const headId = activeChain[activeChain.length - 1];

  for (const sourceId of activeChain) {
    const row = byId.get(sourceId);
    if (!row) continue;
    const siblings = childrenByParent.get(row.parentRevision ?? ROOT_KEY) ?? [row];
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

  const byId = new Map(rows.map((row) => [row.id, row]));
  const activeChainSet = new Set<string>();
  let cursor = chatRow?.headRevision ?? null;
  while (cursor && !activeChainSet.has(cursor)) {
    activeChainSet.add(cursor);
    cursor = byId.get(cursor)?.parentRevision ?? null;
  }

  const childrenByParent = new Map<string, SceneTreeRow[]>();
  for (const row of rows) {
    const key = row.parentRevision ?? ROOT_KEY;
    const list = childrenByParent.get(key) ?? [];
    list.push(row);
    childrenByParent.set(key, list);
  }
  for (const list of childrenByParent.values()) list.sort(compareRows);

  const leafMemo = new Map<string, string>();
  const latestLeaf = (startId: string): string => {
    const cached = leafMemo.get(startId);
    if (cached) return cached;
    const visited: string[] = [];
    const seen = new Set<string>();
    let current = startId;
    while (!seen.has(current)) {
      const memo = leafMemo.get(current);
      if (memo) {
        current = memo;
        break;
      }
      seen.add(current);
      visited.push(current);
      const kids = childrenByParent.get(current);
      if (!kids?.length) break;
      current = kids[kids.length - 1]!.id;
    }
    for (const id of visited) leafMemo.set(id, current);
    return current;
  };

  return (sourceId: string): { activeBranch: boolean; leafRevision: string } => ({
    activeBranch: activeChainSet.has(sourceId),
    leafRevision: byId.has(sourceId) ? latestLeaf(sourceId) : sourceId,
  });
}

export function resolveSceneBranchLeaf(
  store: Store,
  chatId: string,
  sourceId: string
): { activeBranch: boolean; leafRevision: string } {
  return buildSceneTreeResolver(store, chatId)(sourceId);
}

export function captureSceneCheckpointInTransaction(
  store: Store,
  chatId: string,
  sourceId: string
): void {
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

export function ensureSceneCheckpointInTransaction(
  store: Store,
  chatId: string,
  sourceId: string
): void {
  const existing = store.db
    .prepare('SELECT 1 FROM app_metadata WHERE key=?')
    .get(checkpointKey(chatId, sourceId));
  if (!existing) captureSceneCheckpointInTransaction(store, chatId, sourceId);
}

export function updateSceneCheckpointVariableStateInTransaction(
  store: Store,
  chatId: string,
  sourceId: string,
  variableState: { revision: number; values: Record<string, string> } | null
): void {
  const existing = readSceneCheckpoint(store, chatId, sourceId);
  const payload: SceneStateCheckpoint = {
    ...(existing ?? {
      loreState: null,
      illustrationContinuity: null,
    }),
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
    if (varStateRow) {
      store.db
        .prepare('UPDATE chat_variable_states SET revision=?, values_json=? WHERE chat_id=?')
        .run(currentVarRev + 1, '{}', chatId);
    }
    store.db.prepare('DELETE FROM chat_lore_state WHERE chat_id=?').run(chatId);
    if (!options.preserveAuthorNotes) {
      const currentNotesRow = store.db
        .prepare('SELECT revision, notes FROM chat_author_notes WHERE chat_id=?')
        .get(chatId) as { revision: number; notes: string } | undefined;
      const notes = currentNotesRow
        ? parseStoredJson(String(currentNotesRow.notes), 'scene-tree.author-notes-parse')
        : undefined;
      if (currentNotesRow && Array.isArray(notes)) {
        const nextJson = JSON.stringify(
          notes.filter((entry) => entry && typeof entry === 'object' && entry.atRevision === null)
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

    if (chat.headRevision) {
      captureSceneCheckpointInTransaction(store, chatId, chat.headRevision);
    }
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

    if (chat.headRevision) {
      captureSceneCheckpointInTransaction(store, chatId, chat.headRevision);
    }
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
