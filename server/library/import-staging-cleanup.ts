import type { Store } from '../store.js';
import { reportUnexpectedFailure } from '../unexpected-failure.js';
import { pruneUploads } from './uploads.js';
import { prunePreparedArchives } from './native-transfer-archive.js';
import { prunePreparedRisuImports } from '../risu/risu-import-prepared.js';

export function startImportStagingCleanup(
  store: Store,
  canRun: () => boolean = () => true
): () => void {
  const cleanup = () => {
    try {
      if (!canRun()) return;
    } catch (error) {
      reportUnexpectedFailure('import-staging-cleanup', error);
      return;
    }
    for (const prune of [
      () => prunePreparedArchives(store),
      () => prunePreparedRisuImports(store.path),
      () => pruneUploads(store.path),
    ]) {
      try {
        prune();
      } catch (error) {
        reportUnexpectedFailure('import-staging-cleanup', error);
      }
    }
  };
  cleanup();
  const timer = setInterval(cleanup, 60 * 60 * 1000);
  timer.unref();
  return () => clearInterval(timer);
}
