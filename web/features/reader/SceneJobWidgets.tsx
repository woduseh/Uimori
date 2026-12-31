import { readerEndpoints } from '#contracts';
import { useState } from 'react';
import { Dialog } from '../../ui/Dialog.js';
import {
  canContinueTranslation,
  canRejudgeTranslation,
} from '../../../core/translation-recovery.js';
import type { Job } from '../../../core/types.js';
import { callEndpoint } from '../../lib/api.js';
import { runStatusLabels } from '../../lib/run-status-labels.js';
import { formatNumber } from '../../lib/format.js';
import { useAction } from '../../lib/useAction.js';
import { jobErrorDiagnostic } from '../story/job-error-diagnostics.js';
import { LazyDiagnostics } from '../story/LazyDiagnostics.js';
import { ProviderRejectionNotice } from '../providers/provider-rejection.js';
import { endpointRecord, type RecordSource } from '../../lib/query-client.js';

export const retryable = (status: string) =>
  ['failed', 'refused', 'cancelled', 'partial', 'interrupted'].includes(status);

export const activeJob = (job: Job) => job.status === 'queued' || job.status === 'running';

export const jobTitle = (job: Job) =>
  job.kind === 'translation' ? '한국어 번역' : '이전 보조 작업';

export function TranslationCandidateAction({
  job,
  disabled,
  onAccept,
}: {
  job: Job;
  disabled: boolean;
  onAccept: () => void;
}) {
  const [previewId, setPreviewId] = useState<string | null>(null);
  if (!canRejudgeTranslation(job)) return null;
  return (
    <>
      <button
        type="button"
        className="secondary scene-translation-action"
        disabled={disabled}
        onClick={() => setPreviewId(job.id)}
      >
        {'번역 후보 확인'}
      </button>
      {previewId === job.id && (
        <Dialog open wide title="번역 후보 확인" onClose={() => setPreviewId(null)}>
          <p className="muted">
            {'거절 판정을 마치지 못했어요. 모델을 다시 호출하지 않고 이 번역을 사용할 수 있어요.'}
            {job.previousResult && ' 기존 번역은 변경 이력에 남아요.'}
          </p>
          <div className="translation-candidate-text">{job.result?.text}</div>
          <div className="form-actions">
            <button
              type="button"
              disabled={disabled}
              onClick={() => {
                setPreviewId(null);
                onAccept();
              }}
            >
              {'이 번역 사용'}
            </button>
            <button type="button" className="secondary" onClick={() => setPreviewId(null)}>
              {'취소'}
            </button>
          </div>
        </Dialog>
      )}
    </>
  );
}

export const jobActionEndpoints = {
  retry: readerEndpoints.retryJob,
  cancel: readerEndpoints.cancelJob,
  continue: readerEndpoints.continueJob,
  rejudge: readerEndpoints.rejudgeJob,
  accept: readerEndpoints.acceptTranslationCandidate,
};

export function JobActions({
  job,
  refresh,
  onError,
  compact = false,
}: {
  job: Job;
  refresh: () => Promise<void>;
  onError: (error: string | null) => void;
  compact?: boolean;
}) {
  const action = useAction({
    fallbackError: '요청을 완료하지 못했어요.',
    onError: (message) => onError(`${jobTitle(job)}: ${message}`),
  });
  const pending = action.busy;
  const error = action.error;
  const perform = (operation: keyof typeof jobActionEndpoints) =>
    action.run(async () => {
      onError(null);
      await callEndpoint(jobActionEndpoints[operation], { jobId: job.id });
      await refresh();
    });
  const continuable = canContinueTranslation(job);
  return (
    <>
      {continuable && (
        <button
          type="button"
          className="secondary"
          disabled={pending}
          title={`중단된 지점(${formatNumber(job.result?.partialText?.length ?? 0)}자)부터 이어서 번역해요.`}
          onClick={() => void perform('continue')}
        >
          {'이어서 번역'}
        </button>
      )}
      <TranslationCandidateAction
        job={job}
        disabled={pending}
        onAccept={() => void perform('accept')}
      />
      {canRejudgeTranslation(job) && (
        <button
          type="button"
          className="secondary"
          disabled={pending}
          onClick={() => void perform('rejudge')}
        >
          {'번역 판정만 다시 시도'}
        </button>
      )}
      {job.kind !== 'status' && retryable(job.status) && (
        <button
          type="button"
          className="secondary"
          disabled={pending}
          onClick={() => {
            void perform('retry');
          }}
        >
          {job.kind === 'translation'
            ? '현재 설정으로 번역 다시 시도'
            : compact
              ? `${jobTitle(job)} 다시 시도`
              : '이 작업만 다시 시도'}
        </button>
      )}
      {job.kind !== 'status' && activeJob(job) && (
        <button
          type="button"
          className="secondary"
          disabled={pending}
          onClick={() => {
            void perform('cancel');
          }}
        >
          {`${jobTitle(job)} 취소`}
        </button>
      )}
      {error && (
        <small className="error" role="alert">
          {error}
        </small>
      )}
    </>
  );
}

export const jobPayloadRecord = (value: Job & { input?: unknown }) =>
  JSON.stringify(
    {
      jobId: value.id,
      sourceRevision: value.sourceRevision,
      sourceHash: value.sourceHash,
      error: jobErrorDiagnostic(value.error).code,
      input: value.input,
    },
    null,
    2
  );

export function JobCard({
  job,
  refresh,
  onError,
  hideText = false,
}: {
  job: Job;
  refresh: () => Promise<void>;
  onError: (error: string | null) => void;
  hideText?: boolean;
}) {
  const title = jobTitle(job);
  return (
    <section
      className="job"
      data-testid={`job-${job.kind}`}
      data-source-id={job.sourceRevision}
      data-job-id={job.id}
    >
      <h3>
        {job.result?.mock ? `모의 ${title}` : title} <small>{runStatusLabels[job.status]}</small>
      </h3>
      {!hideText && job.result && (job.kind !== 'translation' || job.status === 'completed') && (
        <p>{job.result.text || job.result.label || ''}</p>
      )}
      {job.error && <AuxiliaryError error={job.error} />}
      {canContinueTranslation(job) && (
        <p className="muted">
          {`중단된 지점까지 ${formatNumber(job.result?.partialText?.length ?? 0)}자가 보관돼 있어 이어서 번역할 수 있어요.`}
        </p>
      )}
      {job.rejection && <ProviderRejectionNotice rejection={job.rejection} />}
      <JobActions job={job} refresh={refresh} onError={onError} />
      <LazyDiagnostics<Job & { input?: unknown }>
        source={
          endpointRecord(readerEndpoints.readJob, { jobId: job.id }) as RecordSource<
            Job & { input?: unknown }
          >
        }
        revision={`${job.status}:${job.attempt}:${job.revision}`}
        title={'보조 작업의 실제 입력과 도구'}
      >
        {(value) => <pre>{jobPayloadRecord(value)}</pre>}
      </LazyDiagnostics>
    </section>
  );
}

export function AuxiliaryError({ error }: { error: string }) {
  const diagnostic = jobErrorDiagnostic(error);
  return (
    <div className="error" role="alert">
      <p>{diagnostic.summary}</p>
      <p>{diagnostic.action}</p>
      {diagnostic.code && <small>{`오류 코드: ${diagnostic.code}`}</small>}
    </div>
  );
}
