import { readerEndpoints } from '#contracts';
import { useState } from 'react';
import type { ReaderRun, Run } from '../../../core/types.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { ContextSummaryStatus } from './ContextSummaryStatus.js';
import { formatNumber } from '../../lib/format.js';
import { resolveMainRunDiagnostic } from './main-run-diagnostics.js';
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

export function RunError({
  error,
  status = 'failed',
  rejection,
}: {
  error: string;
  status?: string;
  rejection?: ReaderRun['rejection'];
}) {
  const diagnostic = resolveMainRunDiagnostic({ status, error, rejection });
  const summary = diagnostic?.summary ?? '본문 생성 중 오류가 발생했어요.';
  const action = diagnostic?.action ?? null;
  const code = diagnostic?.code ?? null;
  if (!action && !code) {
    return <p className="error">{summary}</p>;
  }
  return (
    <div className="error" role="alert">
      <p>{summary}</p>
      {action && <p>{action}</p>}
      {code && <small>{`오류 코드: ${code}`}</small>}
    </div>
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
      {shownError && <RunError error={shownError} status={run.status} rejection={run.rejection} />}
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
