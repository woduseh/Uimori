import type { Store } from '../store.js';
import { HttpError } from '../request-validation.js';
import { isCancelledReaderRequest } from '../../core/reader-conversation.js';
import type { Run } from '../../core/types.js';

/** @deprecated 1.x reader dismissal compatibility. Use the task panel for notifications. */
export function dismissReaderRun(store: Store, runId: string) {
  return store.transaction(() => {
    const run = store.db
      .prepare(
        'SELECT chat_id AS chatId,status,source_revision AS sourceRevision,error FROM runs WHERE id=?'
      )
      .get(runId) as
      | {
          chatId: string;
          status: Run['status'];
          sourceRevision: string | null;
          error: string | null;
        }
      | undefined;
    if (!run) throw new HttpError(404, 'Run not found');
    if (!isCancelledReaderRequest(run))
      throw new HttpError(409, 'Only a cancelled request can be dismissed from the reader');
    const changed = store.db
      .prepare('INSERT OR IGNORE INTO dismissed_reader_runs(run_id) VALUES(?)')
      .run(runId);
    if (changed.changes) store.event(run.chatId, 'reader.run-dismissed', runId);
    return { chatId: run.chatId, runId, readerDismissed: true as const };
  });
}
