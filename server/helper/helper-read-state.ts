import type { Store } from '../store.js';
import { AppError } from '../app-errors.js';

export const HELPER_ACTIVITY_EVENT_KINDS =
  "('task.completed','task.failed','task.cancelled','task.interrupted')";

export function markHelperConversationRead(
  store: Store,
  conversationId: string,
  activityEventSeq: number
) {
  let raised = false;
  const result = store.transaction(() => {
    if (!store.db.prepare('SELECT 1 FROM helper_conversations WHERE id=?').get(conversationId))
      throw new AppError(404, 'HELPER_CONVERSATION_NOT_FOUND');
    const latest = Number(
      store.db
        .prepare(
          `SELECT COALESCE(MAX(seq),0) AS seq FROM helper_events WHERE conversation_id=? AND kind IN ${HELPER_ACTIVITY_EVENT_KINDS}`
        )
        .get(conversationId)!.seq
    );
    const sequence = Math.min(activityEventSeq, latest);
    if (sequence > 0)
      raised = !!store.db
        .prepare(
          `INSERT INTO helper_conversation_reads(conversation_id,read_activity_seq) VALUES(?,?)
          ON CONFLICT(conversation_id) DO UPDATE SET read_activity_seq=excluded.read_activity_seq
          WHERE excluded.read_activity_seq > helper_conversation_reads.read_activity_seq`
        )
        .run(conversationId, sequence).changes;
    const row = store.db
      .prepare('SELECT read_activity_seq FROM helper_conversation_reads WHERE conversation_id=?')
      .get(conversationId);
    return { readActivityEventSeq: row ? Number(row.read_activity_seq) : 0 };
  });
  if (raised) store.invalidated('helper-list');
  return result;
}
