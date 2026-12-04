import { useState } from 'react';
import { readerEndpoints } from '#contracts';
import {
  canContinueTranslation,
  canRejudgeTranslation,
} from '../../../core/translation-recovery.js';
import type { Job } from '../../../core/types.js';
import { callEndpoint, labels } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { formatNumber } from '../../lib/format.js';
import { auxiliaryErrorDiagnostic } from '../story/auxiliary-error.js';
import { LazyDiagnostics } from '../story/LazyDiagnostics.js';
import { ProviderRejectionNotice } from '../providers/provider-rejection.js';
import { endpointRecord, type RecordSource } from '../../lib/query-client.js';

export const retryable = (status: string) =>
  ['failed', 'cancelled', 'partial', 'interrupted'].includes(status);

export const activeJob = (job: Job) => job.status === 'queued' || job.status === 'running';

export const jobTitle = (job: Job) =>
  job.kind === 'translation'
    ? '한국어 번역'
    : job.kind === 'status'
      ? '이전 보조 작업'
      : `${job.imageTarget?.mode === 'translation' ? '번역' : '원문'} 이미지 배치`;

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
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const perform = async (operation: 'retry' | 'cancel' | 'rejudge' | 'continue') => {
    setPending(true);
    setError(null);
    onError(null);
    try {
      const endpoint =
        operation === 'retry'
          ? readerEndpoints.retryJob
          : operation === 'cancel'
            ? readerEndpoints.cancelJob
            : operation === 'continue'
              ? readerEndpoints.continueJob
              : readerEndpoints.rejudgeJob;
      await callEndpoint(endpoint, { jobId: job.id });
      await refresh();
    } catch (cause) {
      const message = toUiMessage(cause, '요청을 완료하지 못했어요.');
      setError(message);
      onError(`${jobTitle(job)}: ${message}`);
    } finally {
      setPending(false);
    }
  };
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
      error: auxiliaryErrorDiagnostic(value.error).code,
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
        {job.result?.mock ? `모의 ${title}` : title} <small>{labels[job.status]}</small>
      </h3>
      {!hideText && job.result && (job.kind !== 'translation' || job.status === 'completed') && (
        <p>
          {job.result.text ||
            job.result.label ||
            (job.kind === 'image' ? `이미지 ${job.result.annotations?.length ?? 0}개 표시` : '')}
        </p>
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
  const diagnostic = auxiliaryErrorDiagnostic(error);
  return (
    <div className="error" role="alert">
      <p>{diagnostic.summary}</p>
      <p>{diagnostic.action}</p>
      {diagnostic.code && <small>{`오류 코드: ${diagnostic.code}`}</small>}
    </div>
  );
}
