import type { Run, RunSnapshot } from './types.js';

export type MainJudgmentCandidate = Pick<Run, 'status' | 'partialText' | 'sourceRevision'> & {
  error?: Run['error'];
  snapshot?: Pick<
    RunSnapshot,
    | 'mainJudgmentPending'
    | 'settled'
    | 'mainJudgmentEnabled'
    | 'mainJudgment'
    | 'nativeRisuExecution'
  >;
};

export function canRecoverMainJudgment(run: MainJudgmentCandidate): boolean {
  return (
    !!run.snapshot &&
    ((run.status === 'failed' &&
      (!!run.error?.startsWith('JEV_') || !!run.error?.startsWith('JUDGMENT_'))) ||
      (run.status === 'interrupted' && run.snapshot.mainJudgmentPending === true)) &&
    !run.sourceRevision &&
    !run.snapshot.settled &&
    run.snapshot.mainJudgmentEnabled === true &&
    !!run.snapshot.mainJudgment &&
    run.partialText === run.snapshot.mainJudgment.response &&
    !run.snapshot.nativeRisuExecution?.output
  );
}
