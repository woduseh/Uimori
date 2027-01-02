import { readerEndpoints } from '#contracts';
import { useState } from 'react';
import type { ReaderRun, Run } from '../../../core/types.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { formatNumber } from '../../lib/format.js';
import { resolveMainRunDiagnostic } from './main-run-diagnostics.js';
import { ProviderRejectionNotice } from '../providers/provider-rejection.js';

export function LoreSelectionStatus({ snapshot }: { snapshot: Run['snapshot'] }) {
  const receipt = snapshot.loreSelection;
  if (!receipt?.entries.length) return null;
  const resourceChars = new Map<string, number>();
  for (const item of snapshot.resources) resourceChars.set(item.id, item.text.length);
  for (const item of snapshot.narrative?.visibleResources ?? []) {
    if (!resourceChars.has(item.id)) resourceChars.set(item.id, item.text.length);
  }
  const isSupplementId = (id: string) => id.startsWith('visual:') || id.startsWith('voice:');
  const loreChars = (key: string, ids: string[]) => {
    const [reference, role] = key.split(':');
    const prefix = `package:${reference.split('@')[0]}:${role}:lore:`;
    return ids.reduce(
      (total, id) => total + (resourceChars.get(id) ?? resourceChars.get(`${prefix}${id}`) ?? 0),
      0
    );
  };
  return (
    <ul className="muted" aria-label={'로어 선별 결과'}>
      {receipt.entries.map((entry) => {
        if (entry.error) {
          return <li key={entry.key}>{`로어 선별을 건너뛰었어요 (${entry.error})`}</li>;
        }
        const loreSelected = entry.selected.filter((id) => !isSupplementId(id));
        const loreOmitted = entry.omitted.filter((item) => !isSupplementId(item.id));
        const visualCount = entry.selected.filter((id) => id.startsWith('visual:')).length;
        const voiceCount = entry.selected.filter((id) => id.startsWith('voice:')).length;
        const supplementParts = [
          visualCount ? `그림 ${visualCount}` : '',
          voiceCount ? `말투 ${voiceCount}` : '',
        ].filter(Boolean);
        const supplementOnly =
          loreSelected.length === 0 &&
          loreOmitted.length === 0 &&
          entry.coverage.total > 0 &&
          entry.selected.length + entry.omitted.length === entry.coverage.total &&
          entry.selected.every(isSupplementId) &&
          entry.omitted.every((item) => isSupplementId(item.id));
        if (supplementOnly) {
          return (
            <li key={entry.key}>
              {supplementParts.length
                ? `장면 보강 선택: ${supplementParts.join(', ')}`
                : `장면 보강 후보 ${entry.coverage.total}개 검토 (추가 선택 없음)`}
            </li>
          );
        }
        const supplementSuffix = supplementParts.length
          ? `, 보강(${supplementParts.join(', ')})`
          : '';
        return (
          <li key={entry.key}>
            {`로어 ${loreSelected.length}개 선택, 문자 ${formatNumber(loreChars(entry.key, loreSelected))} / 예산 ${formatNumber(entry.budget)}, 제외 ${loreOmitted.length}${supplementSuffix}`}
          </li>
        );
      })}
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
  readyContext: _readyContext = true,
}: {
  run: ReaderRun;
  readyContext?: boolean;
}) {
  if (run.opening) return null;
  const effectiveError =
    run.error || (run.contextSummary?.status === 'failed' ? run.contextSummary.error : null);
  const shownError =
    effectiveError && !(run.status === 'cancelled' && effectiveError === 'Run cancelled')
      ? effectiveError
      : null;
  return (
    <>
      {shownError && <RunError error={shownError} status={run.status} />}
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
