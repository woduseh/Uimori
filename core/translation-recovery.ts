import type { Job } from './types.js';

export function canRejudgeTranslation(job: Job): boolean {
  return (
    job.kind === 'translation' &&
    job.judgmentRecoveryAvailable !== false &&
    ((job.status === 'failed' &&
      ['TRANSLATION_REFUSAL_CHECK_FAILED', 'JEV_INPUT_BUDGET', 'JUDGMENT_INPUT_BUDGET'].includes(
        job.error ?? ''
      )) ||
      (job.status === 'interrupted' && job.result?.judgmentPending === true)) &&
    job.result?.mock === false &&
    job.result.judgmentRefused !== true &&
    job.result.partial !== true &&
    typeof job.result.text === 'string' &&
    !!job.result.text.trim() &&
    job.result.sourceRevision === job.sourceRevision &&
    job.result.sourceHash === job.sourceHash
  );
}

export function canContinueTranslation(job: Job): boolean {
  return (
    job.kind === 'translation' &&
    ['failed', 'cancelled', 'interrupted'].includes(job.status) &&
    job.result?.mock === false &&
    job.result.partial === true &&
    typeof job.result.partialText === 'string' &&
    !!job.result.partialText.trim() &&
    job.result.sourceRevision === job.sourceRevision &&
    job.result.sourceHash === job.sourceHash
  );
}
