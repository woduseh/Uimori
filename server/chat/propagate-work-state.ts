import { isDeepStrictEqual } from 'node:util';
import type { WorkValues } from '../../core/work-fields.js';
import type { Store } from '../store.js';
import {
  collectAncestrySourceIds,
  readSceneCheckpoint,
  writeSceneCheckpointRow,
} from './scene-tree.js';

// A change flows down the active path until a descendant made its own choice.
// Siblings without an explicit value must keep the inherited value from before this change.
export function propagateBranchStateInTransaction(
  store: Store,
  params: {
    chatId: string;
    headRevision: string | null;
    targetSourceId: string | null;
    changedControls: boolean;
    baseControls: WorkValues | null;
    nextControls: WorkValues | null;
    changedState: boolean;
    baseState: Record<string, unknown>;
    nextState: Record<string, unknown>;
  }
) {
  const { chatId, headRevision, targetSourceId, baseControls, nextControls, baseState, nextState } =
    params;
  const children = new Map<string | null, string[]>();
  for (const row of store
    .stmt('SELECT id,parent_revision FROM sources WHERE chat_id=?')
    .iterate(chatId)) {
    const parent = row.parent_revision as string | null;
    const list = children.get(parent) ?? [];
    list.push(String(row.id));
    children.set(parent, list);
  }
  if (!children.has(targetSourceId)) return;
  const active = new Set(collectAncestrySourceIds(store, chatId, headRevision));
  let updateControls = params.changedControls;
  let updateState = params.changedState;
  let parent: string | null = targetSourceId;
  while (updateControls || updateState) {
    const list = children.get(parent);
    if (!list) break;
    const next = list.find((id) => active.has(id));
    for (const id of list) {
      if (id === next) continue;
      const cp = readSceneCheckpoint(store, chatId, id) ?? { capturedAt: new Date().toISOString() };
      const freezeControls = updateControls && baseControls && cp.workControls === undefined;
      const freezeState = updateState && cp.workState === undefined;
      if (freezeControls || freezeState) {
        writeSceneCheckpointRow(store, chatId, id, {
          ...cp,
          ...(freezeControls ? { workControls: baseControls, workControlsRevision: 0 } : {}),
          ...(freezeState ? { workState: baseState, workStateRevision: 0 } : {}),
        });
      }
    }
    if (!next) break;
    active.delete(next);
    parent = next;
    const cp = readSceneCheckpoint(store, chatId, next);
    if (!cp) continue;
    let changed = false;
    if (updateControls && nextControls && cp.workControls !== undefined) {
      updateControls = !cp.workControlsRevision && isDeepStrictEqual(cp.workControls, baseControls);
      if (updateControls) {
        cp.workControls = nextControls;
        changed = true;
      }
    }
    if (updateState && cp.workState !== undefined) {
      updateState = !cp.workStateRevision && isDeepStrictEqual(cp.workState, baseState);
      if (updateState) {
        cp.workState = nextState;
        changed = true;
      }
    }
    if (changed) writeSceneCheckpointRow(store, chatId, next, cp);
  }
}
