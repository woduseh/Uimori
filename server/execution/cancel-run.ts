import type { Run } from '../../core/types.js';
import type { Store } from '../store.js';
import { readFlushedMainStreamText } from './response-stream.js';

export function cancelRun(
  store: Store,
  runId: string,
  abortRun?: (runId: string, reason?: string) => void
): Run {
  if (['queued', 'running'].includes(store.run(runId).status)) {
    abortRun?.(runId, 'Run cancelled');
  }
  const partialText = readFlushedMainStreamText(store.db, runId);
  return store.finishRun(runId, 'cancelled', 'Run cancelled', partialText);
}
