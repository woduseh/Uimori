import { failureLabel } from '../core/failure-label.js';

export type UnexpectedFailureSite =
  | 'attempt-finish'
  | 'auto-translation.prepare'
  | 'translation.job'
  | 'background-resume'
  | 'background-task'
  | 'backup-list'
  | 'illustration.job'
  | 'illustration.research-parse'
  | 'illustration.retry-reconcile'
  | 'illustration.runner'
  | 'import-staging-cleanup'
  | 'live-events'
  | 'main.model-call'
  | 'main.run'
  | 'response-stream.finish'
  | 'retention-sweep'
  | 'run.phase-spans'
  | 'scene-tree.author-notes-parse'
  | 'scene-tree.checkpoint-parse'
  | 'scene-tree.continuity-parse'
  | 'server-shutdown'
  | 'server-shutdown-timeout'
  | 'server-startup'
  | 'task-runtime.abort-stale-job'
  | 'uncertain-attempt-finish'
  | 'work-script.on-turn-committed'
  | 'writer-writeback.apply';

const MAX_CAUSES = 4;

function causeChain(error: unknown): unknown[] {
  const chain: unknown[] = [error];
  for (
    let cause = error instanceof Error ? error.cause : undefined;
    cause !== undefined && chain.length < MAX_CAUSES && !chain.includes(cause);
    cause = cause instanceof Error ? cause.cause : undefined
  )
    chain.push(cause);
  return chain;
}

export function reportUnexpectedFailure(site: UnexpectedFailureSite, error: unknown): string {
  const label = causeChain(error).map(failureLabel).join(' <- ');
  process.stderr.write(`UNEXPECTED_FAILURE ${site} ${label}\n`);
  return label;
}
