import { readerEndpoints } from '#contracts';
import { useState } from 'react';
import type { ReaderRun, Run } from '../../../core/types.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { ContextSummaryStatus } from './ContextSummaryStatus.js';
import { ContextFailure } from './context-error.js';
import { formatNumber } from '../../lib/format.js';
import { mainJudgmentError } from './main-judgment-error.js';
import { auxiliaryErrorDiagnostic } from './auxiliary-error.js';
import { ProviderRejectionNotice } from '../providers/provider-rejection.js';

export function LoreSelectionStatus({ snapshot }: { snapshot: Run['snapshot'] }) {
  const receipt = snapshot.loreSelection;
  if (!receipt?.entries.length) return null;
  const chars = (key: string, ids: string[]) => {
    const [reference, role] = key.split(':');
    const prefix = `package:${reference.split('@')[0]}:${role}:lore:`;
    return ids.reduce(
      (total, id) =>
        total + (snapshot.resources.find((item) => item.id === `${prefix}${id}`)?.text.length ?? 0),
      0
    );
  };
  return (
    <ul className="muted" aria-label={'로어 선별 결과'}>
      {receipt.entries.map((entry) => (
        <li key={entry.key}>
          {entry.error
            ? `로어 선별을 건너뛰었어요 (${entry.error})`
            : `로어 ${entry.selected.length}개 선택, 문자 ${formatNumber(chars(entry.key, entry.selected))} / 예산 ${formatNumber(entry.budget)}, 제외 ${entry.omitted.length}`}
        </li>
      ))}
    </ul>
  );
}

function RunError({ error }: { error: string }) {
  const judgment = mainJudgmentError(error);
  if (judgment) return <p className="error">{judgment}</p>;
  if (error.includes('BATCH_')) {
    const batch = auxiliaryErrorDiagnostic(error);
    if (batch.code) {
      return (
        <div className="error" role="alert">
          <p>{batch.summary}</p>
          <p>{batch.action}</p>
          <small>{`오류 코드: ${batch.code}`}</small>
        </div>
      );
    }
  }
  return error.startsWith('CONTEXT_') ||
    error.startsWith('MODEL_REQUIRED:') ||
    error === 'CONNECTION_NOT_AUTHORIZED' ? (
    <div className="error">
      <ContextFailure error={error} />
    </div>
  ) : (
    <p className="error">{error}</p>
  );
}

export function RunNotices({
  run,
  readyContext = true,
}: {
  run: ReaderRun;
  readyContext?: boolean;
}) {
  if (run.opening) return null;
  const shownError =
    run.error &&
    !(run.status === 'cancelled' && run.error === 'Run cancelled') &&
    !(run.contextSummary?.status === 'failed' && run.contextSummary.error === run.error)
      ? run.error
      : null;
  return (
    <>
      {(readyContext || run.contextSummary?.status !== 'ready') && (
        <ContextSummaryStatus summary={run.contextSummary} />
      )}
      {shownError && <RunError error={shownError} />}
      {run.rejection && <ProviderRejectionNotice rejection={run.rejection} />}
      {run.status === 'refused' && <p className="error">{'모델이 생성을 거절했어요.'}</p>}
    </>
  );
}

export function RunCancelButton({
  run,
  refresh,
  onError,
}: {
  run: Pick<ReaderRun, 'id' | 'status'>;
  refresh: () => Promise<void>;
  onError: (error: string | null) => void;
}) {
  const [cancelling, setCancelling] = useState(false);
  if (!['queued', 'running'].includes(run.status)) return null;
  return (
    <button
      type="button"
      className="secondary"
      disabled={cancelling}
      onClick={async () => {
        if (cancelling) return;
        setCancelling(true);
        onError(null);
        try {
          await callEndpoint(readerEndpoints.cancelRun, { runId: run.id });
          await refresh();
        } catch (error) {
          onError(toUiMessage(error));
        } finally {
          setCancelling(false);
        }
      }}
    >
      {'원문 생성 취소'}
    </button>
  );
}

export const rawRunRecord = (full: Run) =>
  JSON.stringify(
    { snapshot: full.snapshot, inputs: full.inputs, toolEvents: full.toolEvents },
    null,
    2
  );
