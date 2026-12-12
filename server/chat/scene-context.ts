import type { DatabaseSync } from 'node:sqlite';
import type { Store } from '../store.js';
import { sceneContextBody } from '#contracts/operations';
import type { SceneContext } from '#contracts';
import { parseInput } from '../endpoint.js';
import { assertRevision } from '../app-errors.js';
import { number } from '../request-validation.js';
export type { SceneContext } from '#contracts';

export const DEFAULT_SCENE_CONTEXT: SceneContext = {
  revision: 0,
  requestText: null,
  requestEnabled: true,
  sceneEnabled: true,
};

export type SceneContextRow = {
  revision: number | null;
  request_text: string | null;
  request_enabled: number | null;
  scene_enabled: number | null;
};

export function sceneContextFromRow(row?: SceneContextRow): SceneContext {
  return row?.revision != null
    ? {
        revision: row.revision,
        requestText: row.request_text,
        requestEnabled: row.request_enabled === 1,
        sceneEnabled: row.scene_enabled === 1,
      }
    : { ...DEFAULT_SCENE_CONTEXT };
}

export function readSceneContext(db: DatabaseSync, sourceId: string): SceneContext {
  const row = db
    .prepare(
      'SELECT revision,request_text,request_enabled,scene_enabled FROM scene_context WHERE source_id=?'
    )
    .get(sourceId) as SceneContextRow | undefined;
  return sceneContextFromRow(row);
}

export function updateSceneContext(store: Store, sourceId: string, value: unknown): SceneContext {
  const { expectedRevision, requestText, requestEnabled, sceneEnabled } = parseInput(
    sceneContextBody,
    value
  );
  number(expectedRevision, 'scene context revision', 0);
  return store.transaction(() => {
    const source = store.sourceMetadata(sourceId);
    const current = readSceneContext(store.db, sourceId);
    assertRevision(current.revision, expectedRevision);
    const next: SceneContext = {
      revision: current.revision + 1,
      requestText: requestText === undefined ? current.requestText : requestText,
      requestEnabled: requestEnabled ?? current.requestEnabled,
      sceneEnabled: sceneEnabled ?? current.sceneEnabled,
    };
    if (
      next.requestText === current.requestText &&
      next.requestEnabled === current.requestEnabled &&
      next.sceneEnabled === current.sceneEnabled
    )
      return current;
    store.db
      .prepare(`INSERT INTO scene_context(source_id,revision,request_text,request_enabled,scene_enabled)
      VALUES(?,?,?,?,?) ON CONFLICT(source_id) DO UPDATE SET revision=excluded.revision,
      request_text=excluded.request_text,request_enabled=excluded.request_enabled,scene_enabled=excluded.scene_enabled`)
      .run(
        sourceId,
        next.revision,
        next.requestText,
        Number(next.requestEnabled),
        Number(next.sceneEnabled)
      );
    store.event(source.chatId, 'source.context', sourceId);
    return next;
  });
}
