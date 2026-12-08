import type { Store } from '../store.js';
import { fields, number, record, text } from '../request-validation.js';
import { AppError } from '../app-errors.js';

export const SCENE_MEMO_MAX_CHARS = 16_000;

export function sceneMemos(store: Store, chatId: string): Map<string, string> {
  return new Map(
    store.db
      .prepare(
        'SELECT s.id,m.memo FROM sources s JOIN scene_memos m ON m.source_id=s.id WHERE s.chat_id=?'
      )
      .all(chatId)
      .map((row) => [String(row.id), String(row.memo)])
  );
}

export function sceneMemo(store: Store, sourceId: string): string {
  return String(
    store.db.prepare('SELECT memo FROM scene_memos WHERE source_id=?').get(sourceId)?.memo ?? ''
  );
}

export function setSceneMemo(store: Store, sourceId: string, value: unknown) {
  const body = record(value);
  fields(body, ['memo', 'expectedMemo']);
  const memo = text(body.memo, 'scene memo', SCENE_MEMO_MAX_CHARS, true).trim();
  const expectedMemo =
    body.expectedMemo === undefined
      ? undefined
      : text(body.expectedMemo, 'expected scene memo', SCENE_MEMO_MAX_CHARS, true).trim();
  return store.transaction(() => {
    const source = store.sourceMetadata(sourceId);
    if (expectedMemo !== undefined && sceneMemo(store, sourceId).trim() !== expectedMemo) {
      throw new AppError(409, 'REVISION_CONFLICT');
    }
    if (memo) {
      store.db
        .prepare('INSERT OR REPLACE INTO scene_memos(source_id,memo,updated_at) VALUES(?,?,?)')
        .run(sourceId, memo, new Date().toISOString());
    } else {
      store.db.prepare('DELETE FROM scene_memos WHERE source_id=?').run(sourceId);
    }
    store.db
      .prepare(
        'INSERT INTO search_dirty_sources(source_id,revision) VALUES(?,1) ON CONFLICT(source_id) DO UPDATE SET revision=revision+1'
      )
      .run(sourceId);
    store.event(source.chatId, 'scene.memo-changed', sourceId, { notify: false });
    return { chatId: source.chatId, sourceId, memo };
  });
}

export function restoreSceneMemos(store: Store, sourceIds: string[], value: unknown): void {
  if (value === undefined) return;
  if (!Array.isArray(value)) throw new AppError(400, 'CHAT_BACKUP_INVALID');
  const now = new Date().toISOString();
  for (const item of value) {
    const entry = record(item);
    const index = number(entry.atIndex, 'scene memo index', 0, sourceIds.length - 1);
    const memo = text(entry.memo, 'scene memo', SCENE_MEMO_MAX_CHARS).trim();
    if (memo) {
      store.db
        .prepare('INSERT OR REPLACE INTO scene_memos(source_id,memo,updated_at) VALUES(?,?,?)')
        .run(sourceIds[index], memo, now);
    }
  }
}
