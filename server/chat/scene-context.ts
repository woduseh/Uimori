import type { DatabaseSync } from 'node:sqlite';
import type { Store } from '../store.js';
import { sceneContextBody } from '#contracts/operations';
import type { SceneContext } from '#contracts';
import { parseInput } from '../endpoint.js';
import { assertRevision } from '../app-errors.js';
import { number } from '../request-validation.js';
import { invalidateManuscriptSearch } from './search-schema.js';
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

export function readEnabledSceneRequests(store: Store, ids: string[]) {
  const requests = new Map<string, string>();
  if (!ids.length) return requests;
  const rows = store.db
    .prepare(`
    SELECT s.id,COALESCE(sc.request_text,r.request,s.request_text) AS request
    FROM sources s LEFT JOIN runs r ON r.id=s.run_id
    LEFT JOIN scene_context sc ON sc.source_id=s.id
    WHERE s.id IN (SELECT value FROM json_each(?)) AND COALESCE(sc.request_enabled,1)=1
  `)
    .all(JSON.stringify(ids));
  for (const row of rows) {
    if (typeof row.request === 'string') requests.set(String(row.id), row.request);
  }
  return requests;
}

export function updateSceneContext(store: Store, sourceId: string, value: unknown): SceneContext {
  const { expectedRevision, requestText, requestEnabled, sceneEnabled } = parseInput(
    sceneContextBody,
    value
  );
  if (expectedRevision !== undefined) number(expectedRevision, 'scene context revision', 0);
  return store.transaction(() => {
    const source = store.sourceMetadata(sourceId);
    const current = readSceneContext(store.db, sourceId);
    if (expectedRevision !== undefined) assertRevision(current.revision, expectedRevision);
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
    if (next.requestText !== current.requestText) invalidateManuscriptSearch(store.db, sourceId);
    store.event(source.chatId, 'source.context', sourceId);
    return next;
  });
}

export function setSceneEnabledInTransaction(
  store: Store,
  chatId: string,
  sourceId: string,
  sceneEnabled: boolean
): SceneContext {
  store.assertInTransaction();
  const current = readSceneContext(store.db, sourceId);
  if (current.sceneEnabled === sceneEnabled) return current;
  const next: SceneContext = {
    revision: current.revision + 1,
    requestText: current.requestText,
    requestEnabled: current.requestEnabled,
    sceneEnabled,
  };
  store.db
    .prepare(
      `INSERT INTO scene_context(source_id,revision,request_text,request_enabled,scene_enabled)
      VALUES(?,?,?,?,?) ON CONFLICT(source_id) DO UPDATE SET revision=excluded.revision,
      request_text=excluded.request_text,request_enabled=excluded.request_enabled,scene_enabled=excluded.scene_enabled`
    )
    .run(
      sourceId,
      next.revision,
      next.requestText,
      Number(next.requestEnabled),
      Number(next.sceneEnabled)
    );
  store.event(chatId, 'source.context', sourceId);
  return next;
}
