import type { Store } from '../store.js';
import { fields, number, record, text } from '../request-validation.js';
import { AppError } from '../app-errors.js';

export function sceneTitles(store: Store, chatId: string): Map<string, string> {
  return new Map(
    store.db
      .prepare(
        'SELECT s.id,t.title FROM sources s JOIN scene_titles t ON t.source_id=s.id WHERE s.chat_id=?'
      )
      .all(chatId)
      .map((row) => [String(row.id), String(row.title)])
  );
}

export function sceneTitle(store: Store, sourceId: string): string {
  return String(
    store.db.prepare('SELECT title FROM scene_titles WHERE source_id=?').get(sourceId)?.title ?? ''
  );
}

export function outlineSceneTitles(store: Store, chatId: string): Map<string, string> {
  const titles = new Map<string, string>();
  for (const row of store.db
    .prepare(`SELECT s.id,n.title FROM outline_writings w
    JOIN outline_nodes n ON n.id=w.node_id
    LEFT JOIN scene_commands c ON c.id=w.command_id
    JOIN sources s ON s.id=COALESCE(w.source_id,c.source_revision)
    WHERE s.chat_id=? AND n.chat_id=s.chat_id AND w.origin='planned'
    ORDER BY CASE n.level WHEN 'beat' THEN 0 WHEN 'episode' THEN 1 WHEN 'arc' THEN 2 WHEN 'mainStory' THEN 3 ELSE 4 END,
      w.created_at,w.id`)
    .all(chatId)) {
    const id = String(row.id);
    if (!titles.has(id)) titles.set(id, String(row.title));
  }
  return titles;
}

export function setSceneTitle(store: Store, sourceId: string, value: unknown) {
  const body = record(value);
  fields(body, ['title', 'expectedTitle']);
  const title = text(body.title, 'scene title', 200, true).trim();
  const expected = text(body.expectedTitle, 'expected scene title', 200, true);
  return store.transaction(() => {
    const source = store.sourceMetadata(sourceId);
    const current = sceneTitle(store, sourceId);
    if (current !== expected && current !== title) throw new AppError(409, 'REVISION_CONFLICT');
    if (title)
      store.db
        .prepare('INSERT OR REPLACE INTO scene_titles(source_id,title) VALUES(?,?)')
        .run(sourceId, title);
    else store.db.prepare('DELETE FROM scene_titles WHERE source_id=?').run(sourceId);
    store.db
      .prepare(
        'INSERT INTO search_dirty_sources(source_id,revision) VALUES(?,1) ON CONFLICT(source_id) DO UPDATE SET revision=revision+1'
      )
      .run(sourceId);
    store.event(source.chatId, 'scene.title-changed', sourceId);
    return { chatId: source.chatId, title };
  });
}

export function restoreSceneTitles(store: Store, sourceIds: string[], value: unknown): void {
  if (value === undefined) return;
  if (!Array.isArray(value)) throw new AppError(400, 'CHAT_BACKUP_INVALID');
  for (const item of value) {
    const entry = record(item);
    const index = number(entry.atIndex, 'scene title index', 0, sourceIds.length - 1);
    const title = text(entry.title, 'scene title', 200).trim();
    store.db
      .prepare('INSERT OR REPLACE INTO scene_titles(source_id,title) VALUES(?,?)')
      .run(sourceIds[index], title);
  }
}
